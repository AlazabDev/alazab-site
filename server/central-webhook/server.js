'use strict';

const express = require('express');
const helmet = require('helmet');
require('dotenv').config({ path: require('node:path').join(__dirname, '..', '.env') });
const router = require('./router');
const { closePool, query } = require('./db');
const { createReadiness, makeShutdown, publicError, pathOnly } = require('../lib/runtime');

const app = express();
const HOST = process.env.CENTRAL_WEBHOOK_HOST || '127.0.0.1';
const PORT = Number(process.env.CENTRAL_WEBHOOK_PORT || 4010);

app.set('trust proxy', 1);
app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(express.json({
  limit: process.env.CENTRAL_WEBHOOK_JSON_LIMIT || '10mb',
  verify(req, res, buf) {
    if (buf?.length) req.rawBody = Buffer.from(buf);
  },
}));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
const readiness = createReadiness({ database: async () => (await query('SELECT 1 AS ready')).rows[0]?.ready === 1 });
app.get('/ready', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const result = await readiness();
  res.status(result.ok ? 200 : 503).json(result);
});
app.use('/', router);

app.use((req, res) => res.status(404).json({ error: 'Not found', path: pathOnly(req.originalUrl) }));
app.use((error, req, res, _next) => {
  console.error('[central-webhook]', error.message);
  if (res.headersSent) return _next(error);
  const safeError = publicError(error);
  res.status(safeError.status).json({ error: safeError.message });
});

const server = app.listen(PORT, HOST, () => {
  console.log(`Alazab Central Webhook listening on http://${HOST}:${PORT}`);
});

const { shutdown } = makeShutdown(server, { close: closePool, timeoutMs: 4000 });
server.on('error', error => {
  console.error('[central-webhook][listen]', error.code);
  process.exit(['EADDRINUSE', 'EACCES'].includes(error.code) ? 78 : 1);
});
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', () => shutdown('unhandledRejection', 1));
process.on('uncaughtException', () => shutdown('uncaughtException', 1));

module.exports = app;
