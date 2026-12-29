/**
 * index.js — Alazab API Server (Production-ready)
 * =================================================
 * Express server with:
 *  - Security headers (Helmet)
 *  - CORS with origin whitelist
 *  - Rate limiting per route group
 *  - Raw-body preservation for webhook signature validation
 *  - Graceful shutdown on SIGTERM/SIGINT
 *  - Admin dashboard API
 */

'use strict';

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { createReadiness, makeShutdown, pathOnly, publicError, stripeWebhookMount } = require('./lib/runtime');
require('dotenv').config();

// ── Logger ────────────────────────────────────────────────────
// Logger must be initialized before any startup checks use it.
const logger = require('./logger');

// ── Database ────────────────────────────────────────────────────

// تحقق من وجود متغيرات Supabase
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  logger.warn('[BOOT][WARN] Supabase credentials missing — Stripe DB features disabled');
}

// ── Routes ────────────────────────────────────────────────────
const authRoutes = require('./routes/auth');
const apiRoutes = require('./routes/api');
const webhookRoutes = require('./routes/webhook');
const metaRoutes = require('./routes/meta');
const tiktokRoutes = require('./routes/tiktok');
const stripeRoutes = require('./routes/stripe');
const twilioRoutes = require('./routes/twilio');
const vonageRoutes = require('./routes/vonage');
const ionicRoutes = require('./routes/ionic');
const webhookToolRoutes = require('./routes/webhook-tool');
const telegramRoutes = require('./routes/telegram');
const elevenlabsRoutes = require('./routes/elevenlabs');
const elevenlabsV1Routes = require('./routes/elevenlabs-v1');
const adminRoutes = require('./routes/admin');
const mcpRoutes = require('./routes/mcp');
const dynamicRoutes = require('./routes/dynamic-routes');
const calWebhookRoutes = require('./routes/cal-webhook');
const paytabsRoutes = require('./routes/paytabs');
const telemetryRoutes = require('./routes/telemetry');
const azRoutes = require('./routes/az');

const app = express();
app.set('trust proxy', 'loopback');

const PORT = Number(process.env.PORT || 3004);
const NODE_ENV = process.env.NODE_ENV || 'development';
const APP_NAME = 'Alazab API Server';

// ── Env check ─────────────────────────────────────────────────
const REQUIRED_ENV = ['PORT'];
const OPTIONAL_ENV = [
  'FRONTEND_URL',
  'WHATSAPP_VERIFY_TOKEN',
  'WHATSAPP_WEBHOOK_VERIFY_TOKEN',
  'META_APP_SECRET',
  'FACEBOOK_APP_SECRET',
  'WHATSAPP_ACCESS_TOKEN',
  'PHONE_NUMBER_ID',
  'ELEVENLABS_API_KEY',
  'ELEVENLABS_AGENT_ID',
  'ELEVENLABS_WEBHOOK_SECRET',
  'TELEGRAM_BOT_TOKEN',
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'ADMIN_API_KEY',
  'VONAGE_SIGNATURE_SECRET',
  'VONAGE_VERIFY_WEBHOOK_URL',
  'VONAGE_TELEGRAM_CHAT_ID',
  'CAL_WEBHOOK_SECRET',
];
const STRIPE_ENV = [
  'STRIPE_SECRET_KEY',
  'STRIPE_PUBLISHABLE_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'DEFAULT_CURRENCY',
  'DEFAULT_TAX_RATE',
];

function maskValue(v) {
  if (!v) return 'missing';
  return 'configured';
}

for (const key of STRIPE_ENV) {
  logger.info(`[BOOT] ${key}=${maskValue(process.env[key])}`);
}

function startupEnvCheck() {
  logger.info(`[BOOT] ${APP_NAME} v${require('./package.json').version}`);
  logger.info(`[BOOT] NODE_ENV=${NODE_ENV}  PORT=${PORT}  PID=${process.pid}`);

  for (const key of REQUIRED_ENV) {
    if (!process.env[key]) logger.warn(`[BOOT][WARN] Missing required env: ${key}`);
  }
  for (const key of OPTIONAL_ENV) {
    logger.info(`[BOOT] ${key}=${maskValue(process.env[key])}`);
  }

  if (!process.env.WHATSAPP_VERIFY_TOKEN && process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN) {
    process.env.WHATSAPP_VERIFY_TOKEN = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
  }
  if (!process.env.META_APP_SECRET && process.env.FACEBOOK_APP_SECRET) {
    process.env.META_APP_SECRET = process.env.FACEBOOK_APP_SECRET;
  }

  if (!process.env.WHATSAPP_VERIFY_TOKEN) {
    logger.warn('[BOOT][WARN] WHATSAPP_VERIFY_TOKEN missing — webhook verification may fail');
  }
  if (!process.env.META_APP_SECRET) {
    logger.warn('[BOOT][WARN] META_APP_SECRET missing — Meta signature validation disabled');
  }
  if (!process.env.ADMIN_API_KEY) {
    logger.warn('[BOOT][WARN] ADMIN_API_KEY missing — admin dashboard API is disabled');
  }
}

startupEnvCheck();

// ── Security headers ──────────────────────────────────────────
app.use(helmet({ crossOriginResourcePolicy: false }));

// ── CORS ──────────────────────────────────────────────────────
const allowedOrigins = [
  process.env.FRONTEND_URL || 'https://alazab.com',
  'https://www.alazab.com',
  'https://azab.services',
  ...String(process.env.CORS_ALLOWED_ORIGINS || '').split(',').map(x=>x.trim()).filter(Boolean),
];

if (NODE_ENV !== 'production') {
  allowedOrigins.push('http://localhost:8081', 'http://localhost:5173', 'http://localhost:3000');
}

function isOriginAllowed(origin) {
  if (!origin) return true;
  if (allowedOrigins.includes(origin)) return true;
  if (NODE_ENV !== 'production' && /^https:\/\/[a-z0-9-]+\.lovable\.app$/i.test(origin)) return true;
  return false;
}

app.use(
  cors({
    origin(origin, cb) {
      isOriginAllowed(origin) ? cb(null, true) : cb(new Error(`CORS blocked: ${origin}`));
    },
    credentials: true,
  })
);

// ── HTTP Logging (Morgan → Winston) ──────────────────────────
// Never log query strings (webhook verification tokens and OAuth codes).
morgan.token('safe-path', req => pathOnly(req.originalUrl));
app.use(
  morgan(':remote-addr :method :safe-path :status :res[content-length] :response-time ms', {
    stream: logger.stream,
    skip: (req) => req.path === '/health' || req.path === '/ready',
  })
);

// ── Rate limits ───────────────────────────────────────────────
const rateLimitKeyGen = (req) => req.ip;

const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 2000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests' },
  keyGenerator: rateLimitKeyGen,
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts' },
  keyGenerator: rateLimitKeyGen,
});

const webhookLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many webhook requests' },
  keyGenerator: rateLimitKeyGen,
});

const elevenlabsLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 500,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many ElevenLabs requests' },
  keyGenerator: rateLimitKeyGen,
});

const adminLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 500,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many admin requests' },
  keyGenerator: rateLimitKeyGen,
});

app.use((req, res, next) => {
  if (req.path === '/health' || req.path === '/api/health' || req.path === '/ready') return next();
  return globalLimiter(req, res, next);
});

// ── Request ID ────────────────────────────────────────────────
app.use((req, res, next) => {
  req.requestId = crypto.randomUUID();
  res.setHeader('X-Request-Id', req.requestId);
  next();
});

// ── Helpers ───────────────────────────────────────────────────
function rawBodySaver(req, res, buf) {
  if (buf && buf.length) {
    req.rawBody = Buffer.from(buf);
  }
}

// ── Health / readiness ────────────────────────────────────────
app.get('/health', (req, res) => {
  res.status(200).json({ ok: true });
});

app.get('/api/health', (req, res) => {
  res.status(200).json({ ok: true });
});

// Keep liveness independent from dependencies. Concurrent probes share one bounded check.
const readiness = createReadiness({
  database: async () => {
    const { query } = require('./db');
    const result = await query('SELECT 1 AS ready');
    return result?.rows?.[0]?.ready === 1;
  },
  mcp_gateway: async () => {
    const port = Number(process.env.MCP_PORT || 4005);
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(2500),
    });
    return response.ok && (await response.json())?.service === 'alazab-mcp';
  },
});
app.get('/ready', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const result = await readiness();
  res.status(result.ok ? 200 : 503).json(result);
});

// Mount only the webhook before standard parsers. The router itself owns express.raw.
app.use('/api/stripe', stripeWebhookMount(stripeRoutes));

// ── Admin graphical dashboard ─────────────────────────────────
app.get(['/dashboard', '/admin', '/admin/dashboard'], (req, res) => {
  res.redirect('/');
});

// ── Telegram routes (before body parsers) ─────────────────────
app.use('/api', telegramRoutes);

// ── WhatsApp callback: only signed POST receives raw body; admin endpoints use their own key.
app.use('/api/webhook', webhookLimiter);
app.post('/api/webhook/whatsapp',
  express.raw({ type: '*/*', limit: '10mb', verify: rawBodySaver }));
app.use('/api/webhook', webhookRoutes);

// ── ElevenLabs routes ─────────────────────────────────────────
const elevenRawMiddleware = express.raw({ type: '*/*', limit: '30mb', verify: rawBodySaver });
const elevenJsonMiddleware = (req, res, next) => {
  try {
    if (!req.rawBody?.length) {
      req.body = {};
      return next();
    }
    if (req.path === '/webhook') return next();
    req.body = JSON.parse(req.rawBody.toString('utf8'));
    next();
  } catch {
    res.status(400).json({ error: 'Invalid JSON payload in ElevenLabs request' });
  }
};

app.use(
  '/api/elevenlabs',
  elevenlabsLimiter,
  elevenRawMiddleware,
  elevenJsonMiddleware,
  elevenlabsRoutes
);
app.use(
  '/api/v1/elevenlabs',
  elevenlabsLimiter,
  elevenRawMiddleware,
  elevenJsonMiddleware,
  elevenlabsV1Routes
);

// ── Standard body parsing ─────────────────────────────────────
app.use(express.json({ limit: '10mb', verify: rawBodySaver }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// ── Signed Telemetry ingestion ─────────────────────────────────
app.use('/api/telemetry', webhookLimiter, telemetryRoutes);

// ── PayTabs IPN (raw body retained by JSON parser) ──────────────
app.use('/api/paytabs/ipn', webhookLimiter, paytabsRoutes);

// ── Cal.com webhook ────────────────────────────────────────────
app.use('/api/cal/webhook', webhookLimiter, calWebhookRoutes);

// ── Admin dashboard API ───────────────────────────────────────
app.use('/api/admin', adminLimiter, adminRoutes);
app.use('/api/admin', adminLimiter, dynamicRoutes.adminRoutes);
app.use('/api/mcp', adminLimiter, mcpRoutes);

// ── Auth + API + Meta routes ──────────────────────────────────
app.use('/auth/v1', authLimiter, authRoutes);
app.use('/api/v1', apiRoutes);
app.use('/api/meta', metaRoutes);
app.use('/api/tiktok', tiktokRoutes);
app.use('/api/stripe', stripeRoutes);
app.use('/api/webhook-tool', webhookToolRoutes);
app.use('/api/twilio', twilioRoutes);
app.use('/api/vonage', webhookLimiter, vonageRoutes);
app.use('/api/ionic', ionicRoutes);
app.use('/api/az', azRoutes);

app.use(dynamicRoutes.dynamicRouter);

app.get('/api/tiktok/health', (req, res) => {
  res.json({
    status: 'online',
    service: 'tiktok',
    version: '1.0.0',
  });
});

// ── 404 ───────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({
    error: 'Not found',
    path: pathOnly(req.originalUrl),
    method: req.method,
    requestId: req.requestId,
  });
});

// ── Error handler ─────────────────────────────────────────────
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  logger.error('[ERROR]', {
    message: err.message,
    stack: NODE_ENV === 'production' ? undefined : err.stack,
    path: pathOnly(req.originalUrl),
    method: req.method,
    requestId: req.requestId,
  });

  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Payload too large', requestId: req.requestId });
  }
  if (err.message?.startsWith('CORS blocked')) {
    return res.status(403).json({ error: err.message, requestId: req.requestId });
  }
  const safeError = publicError(err);
  res.status(safeError.status).json({
    error: safeError.message,
    requestId: req.requestId,
  });
});

// ── Start server ──────────────────────────────────────────────
const server = app.listen(PORT, '127.0.0.1', () => {
  logger.info(`${APP_NAME} running on http://127.0.0.1:${PORT}`);
  logger.info('Health:  /health   Ready:   /ready');
  logger.info('Auth:    /auth/v1/  API:     /api/v1/');
  logger.info('Webhook: GET|POST /api/webhook/whatsapp');
  logger.info('Cal:     POST /api/cal/webhook');
  logger.info('PayTabs: POST /api/paytabs/ipn');
  logger.info('Telemetry: POST /api/telemetry');
  logger.info('Eleven:  /api/elevenlabs/  Meta: /api/meta/');
  logger.info('Admin:   /api/admin/status (requires X-Admin-Key header)');
  logger.info('MCP:     /api/mcp/health  /api/mcp/tools  /api/mcp/call');

  const { testDbConnection } = require('./db');
  testDbConnection().catch((err) => logger.warn('DB connection test failed:', err.message));
});

server.on('error', (error) => {
  logger.error('[LISTEN]', { code: error.code, message: error.message });
  process.exit(['EADDRINUSE', 'EACCES'].includes(error.code) ? 78 : 1);
});

// ── Graceful shutdown ──────────────────────────────────────────
const { shutdown } = makeShutdown(server, {
  timeoutMs: 9000,
  log: logger,
  close: () => require('./db').closePool(),
});

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('uncaughtException', (err) => {
  logger.error('[uncaughtException]', { message: err.message, stack: err.stack });
  shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (reason) => {
  logger.error('[unhandledRejection]', { reason: String(reason) });
  shutdown('unhandledRejection', 1);
});

module.exports = app;
