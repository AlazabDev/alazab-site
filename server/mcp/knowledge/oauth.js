'use strict';

/**
 * Local, self-contained OAuth 2.1 authorization server for the Alazab Knowledge MCP.
 *
 *  - Authorization Code grant with mandatory PKCE (S256 only)
 *  - RFC 9207 issuer identification (`iss` on every authorization response)
 *  - RFC 8707 resource binding (audience is always the MCP resource URL)
 *  - RFC 8414 / RFC 9728 discovery
 *  - client_secret_basic is the only token-endpoint client authentication method
 *  - the administrator is verified (password) before any authorization code is issued
 *  - redirect URIs are compared literally against the registered list
 *
 * No Supabase, no AzAuth, no external dependency. All state lives in one 0600 JSON
 * file inside a private directory (never inside the public storage tree).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const express = require('express');

const scrypt = promisify(crypto.scrypt);

const SCOPE_READ = 'knowledge:read';
const SCOPE_WRITE = 'knowledge:write';
const PERMISSION_SCOPES = [SCOPE_READ, SCOPE_WRITE];
const SUPPORTED_SCOPES = [...PERMISSION_SCOPES, 'offline_access'];

const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 30 * 24 * 3600;
const CODE_TTL_S = 60;
const REQUEST_TTL_S = 600;

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (value) => crypto.createHash('sha256').update(value).digest();
const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex');

function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha256(String(a)), sha256(String(b)));
}

/* ------------------------------------------------------------------ secrets */

const PASSWORD_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alike characters

function generatePassword() {
  const groups = [];
  for (let g = 0; g < 5; g += 1) {
    let part = '';
    for (let i = 0; i < 5; i += 1) part += PASSWORD_ALPHABET[crypto.randomInt(PASSWORD_ALPHABET.length)];
    groups.push(part);
  }
  return groups.join('-'); // ~123 bits
}

const generateClientSecret = () => b64u(crypto.randomBytes(32));
const hashClientSecret = (secret) => 'sha256:' + sha256Hex(secret);

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${b64u(salt)}$${b64u(key)}`;
}

async function verifyPassword(password, stored) {
  if (typeof password !== 'string' || password.length === 0 || password.length > 256) return false;
  const parts = String(stored).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const expected = Buffer.from(parts[5], 'base64url');
  const key = await scrypt(password, Buffer.from(parts[4], 'base64url'), expected.length, {
    N: Number(parts[1]),
    r: Number(parts[2]),
    p: Number(parts[3]),
  });
  return key.length === expected.length && crypto.timingSafeEqual(key, expected);
}

/* -------------------------------------------------------------------- state */

function validateRedirectUri(uri) {
  if (typeof uri !== 'string' || uri.length === 0 || uri.length > 2048) throw new Error('Invalid redirect URI');
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error(`Redirect URI is not a valid absolute URL: ${uri}`);
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error('Redirect URI must use https (http is allowed for loopback only)');
  }
  if (parsed.hash || uri.includes('#')) throw new Error('Redirect URI must not contain a fragment');
  if (parsed.username || parsed.password) throw new Error('Redirect URI must not contain credentials');
  if (uri.includes('*')) throw new Error('Wildcards are not allowed in redirect URIs');
  return uri;
}

function validateState(data) {
  if (!data || data.version !== 1) throw new Error('Unsupported OAuth state file');
  if (typeof data.signing_key !== 'string' || Buffer.from(data.signing_key, 'base64url').length < 32) {
    throw new Error('OAuth state has no valid signing key');
  }
  if (!data.admin || typeof data.admin.password_hash !== 'string') throw new Error('OAuth state has no admin');
  if (!data.clients || typeof data.clients !== 'object') throw new Error('OAuth state has no clients');
  if (!Number.isInteger(data.epoch)) throw new Error('OAuth state has no epoch');
  if (!data.refresh || typeof data.refresh !== 'object') data.refresh = {};
}

function createStateStore(dir) {
  const file = path.join(dir, 'oauth.json');
  let cache = null;
  let stamp = '';

  function assertPrivate(target, expected) {
    if (process.platform === 'win32') return;
    const mode = fs.statSync(target).mode;
    if (mode & 0o077) throw new Error(`${target} must be private (chmod ${expected})`);
  }

  function fingerprint() {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  }

  function read() {
    const current = fingerprint();
    if (cache && current === stamp) return cache;
    assertPrivate(dir, '700');
    assertPrivate(file, '600');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    validateState(data);
    cache = data;
    stamp = current;
    return cache;
  }

  function write(next) {
    const tmp = path.join(dir, `.oauth-${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    cache = next;
    stamp = fingerprint();
  }

  function mutate(fn) {
    const draft = structuredClone(read());
    fn(draft);
    write(draft);
    return draft;
  }

  return { dir, file, read, write, mutate, exists: () => fs.existsSync(file) };
}

/** Create the state file (fails if it already exists). Returns the one-time plaintext secrets. */
async function initState(dir, { clientId, clientName, redirectUris, adminId = 'admin' } = {}) {
  if (!clientId || !/^[A-Za-z0-9._-]{3,64}$/.test(clientId)) throw new Error('Invalid client id');
  (redirectUris || []).forEach(validateRedirectUri);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const adminPassword = generatePassword();
  const clientSecret = generateClientSecret();
  const state = {
    version: 1,
    epoch: 1,
    created_at: new Date().toISOString(),
    signing_key: b64u(crypto.randomBytes(32)),
    admin: { id: adminId, password_hash: await hashPassword(adminPassword) },
    clients: {
      [clientId]: {
        name: clientName || clientId,
        secret_hash: hashClientSecret(clientSecret),
        redirect_uris: [...new Set(redirectUris || [])],
        scopes: [...PERMISSION_SCOPES],
      },
    },
    refresh: {},
  };
  const file = path.join(dir, 'oauth.json');
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return { clientId, clientSecret, adminId, adminPassword };
}

function subkey(state, label) {
  return crypto.createHmac('sha256', Buffer.from(state.signing_key, 'base64url')).update(label).digest();
}

/* ------------------------------------------------------------------- tokens */

function signJwt(state, claims) {
  const header = b64u(JSON.stringify({ alg: 'HS256', typ: 'at+jwt' }));
  const payload = b64u(JSON.stringify(claims));
  const signature = crypto.createHmac('sha256', subkey(state, 'access-token')).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${b64u(signature)}`;
}

function mintAccessToken(state, { issuer, resource, clientId, scope, ttl = ACCESS_TTL_S, now = Date.now(), grantType = 'authorization_code' }) {
  const iat = Math.floor(now / 1000);
  return signJwt(state, {
    iss: issuer,
    sub: grantType === 'client_credentials' ? `service:${clientId}` : state.admin.id,
    aud: resource,
    client_id: clientId,
    grant_type: grantType,
    scope,
    ep: state.epoch,
    iat,
    exp: iat + ttl,
    jti: crypto.randomUUID(),
  });
}

class OAuthError extends Error {
  constructor(error, description, status = 400) {
    super(description || error);
    this.oauthError = error;
    this.status = status;
  }
}

function verifyJwt(state, token, { issuer, resource, now = Date.now() }) {
  const parts = String(token).split('.');
  if (parts.length !== 3) throw new OAuthError('invalid_token', 'Malformed token', 401);
  let header;
  let claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    throw new OAuthError('invalid_token', 'Malformed token', 401);
  }
  if (!header || header.alg !== 'HS256') throw new OAuthError('invalid_token', 'Unsupported token algorithm', 401);
  const expected = crypto.createHmac('sha256', subkey(state, 'access-token')).update(`${parts[0]}.${parts[1]}`).digest();
  const given = Buffer.from(parts[2], 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    throw new OAuthError('invalid_token', 'Invalid token signature', 401);
  }
  const seconds = Math.floor(now / 1000);
  if (!claims || typeof claims !== 'object') throw new OAuthError('invalid_token', 'Malformed token', 401);
  if (claims.iss !== issuer) throw new OAuthError('invalid_token', 'Token issuer mismatch', 401);
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audience.includes(resource)) throw new OAuthError('invalid_token', 'Token audience mismatch', 401);
  if (!Number.isFinite(claims.exp) || claims.exp <= seconds) throw new OAuthError('invalid_token', 'Token expired', 401);
  if (claims.nbf !== undefined && claims.nbf > seconds) throw new OAuthError('invalid_token', 'Token not active yet', 401);
  if (claims.ep !== state.epoch) throw new OAuthError('invalid_token', 'Token has been revoked', 401);
  const machineGrant = claims.grant_type === 'client_credentials';
  if (machineGrant && claims.client_id !== 'azauth') {
    throw new OAuthError('invalid_token', 'Machine client not allowed', 401);
  }
  const expectedSubject = machineGrant
    ? `service:${claims.client_id}`
    : state.admin.id;
  if (claims.sub !== expectedSubject) {
    throw new OAuthError('invalid_token', 'Token subject mismatch', 401);
  }
  const client = state.clients[claims.client_id];
  if (!client) throw new OAuthError('invalid_token', 'Token client is unknown', 401);
  const scopes = new Set(String(claims.scope || '').split(' ').filter((s) => PERMISSION_SCOPES.includes(s) && client.scopes.includes(s)));
  return { sub: claims.sub, clientId: claims.client_id, scopes, exp: claims.exp };
}

/* ----------------------------------------------------------------- helpers */

function createLimiter({ max, windowMs, now = Date.now }) {
  const entries = new Map();
  function live(key) {
    const entry = entries.get(key);
    if (entry && now() - entry.first > windowMs) {
      entries.delete(key);
      return null;
    }
    return entry || null;
  }
  return {
    blocked: (key) => (live(key)?.count || 0) >= max,
    fail(key) {
      const entry = live(key) || { count: 0, first: now() };
      entry.count += 1;
      entries.set(key, entry);
      if (entries.size > 5000) entries.delete(entries.keys().next().value);
    },
    clear: (key) => entries.delete(key),
  };
}

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function formDecode(value) {
  try {
    return decodeURIComponent(String(value).replace(/\+/g, '%20'));
  } catch {
    return null;
  }
}

function parseBasic(header) {
  const match = /^Basic\s+([A-Za-z0-9+/=_-]+)$/i.exec(String(header || ''));
  if (!match) return null;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const index = decoded.indexOf(':');
  if (index < 1) return null;
  const id = formDecode(decoded.slice(0, index));
  const secret = formDecode(decoded.slice(index + 1));
  return id === null || secret === null ? null : { id, secret };
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) out[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return out;
}

function noStore(res) {
  res.set({
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
}

/* ---------------------------------------------------------------- provider */

function createOAuthProvider({ issuer, resource, publicOrigin, store, log = () => {}, now = () => Date.now() }) {
  issuer = String(issuer).replace(/\/$/, '');
  const secureCookie = publicOrigin.startsWith('https://');
  const issuerPath = new URL(issuer).pathname.replace(/\/$/, '');
  const endpoint = (name) => `${issuer}/oauth/${name}`;
  const codes = new Map(); // code -> record | tombstone
  const loginLimiter = createLimiter({ max: 5, windowMs: 15 * 60 * 1000, now });
  const globalLoginLimiter = createLimiter({ max: 30, windowMs: 15 * 60 * 1000, now });
  const clientLimiter = createLimiter({ max: 20, windowMs: 15 * 60 * 1000, now });

  const sweeper = setInterval(() => {
    const t = now();
    for (const [key, rec] of codes) if (rec.exp * 1000 < t) codes.delete(key);
  }, 30000);
  sweeper.unref();

  const requestKey = (state) => subkey(state, 'authorize-request');

  function clientIp(req) {
    const remote = req.socket.remoteAddress || '';
    const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    const forwarded = loopback ? req.headers['x-real-ip'] : null;
    return String(forwarded || remote || 'unknown').slice(0, 64);
  }

  function signRequest(state, payload) {
    const body = b64u(JSON.stringify(payload));
    return `${body}.${b64u(crypto.createHmac('sha256', requestKey(state)).update(body).digest())}`;
  }

  function openRequest(state, token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 2) return null;
    const expected = crypto.createHmac('sha256', requestKey(state)).update(parts[0]).digest();
    const given = Buffer.from(parts[1], 'base64url');
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    try {
      const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      return payload.exp * 1000 > now() ? payload : null;
    } catch {
      return null;
    }
  }

  function single(source, name) {
    const value = source[name];
    if (value === undefined) return undefined;
    if (typeof value !== 'string') throw new OAuthError('invalid_request', `Parameter ${name} must appear exactly once`);
    return value;
  }

  function pickScopes(requested, client) {
    const list = requested ? requested.split(' ').filter(Boolean) : [];
    for (const scope of list) {
      if (!SUPPORTED_SCOPES.includes(scope)) throw new OAuthError('invalid_scope', `Unsupported scope: ${scope}`);
      if (PERMISSION_SCOPES.includes(scope) && !client.scopes.includes(scope)) {
        throw new OAuthError('invalid_scope', `Scope not allowed for this client: ${scope}`);
      }
    }
    const permissions = list.filter((s) => PERMISSION_SCOPES.includes(s));
    const granted = permissions.length ? permissions : [...client.scopes];
    if (list.includes('offline_access')) granted.push('offline_access');
    return [...new Set(granted)];
  }

  function page(res, status, title, body) {
    noStore(res);
    res.status(status);
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    res.set('X-Frame-Options', 'DENY');
    res.type('html').send(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title><style>
body{font:16px/1.6 system-ui,Segoe UI,Tahoma,sans-serif;background:#f4f4f2;color:#1c1c1a;margin:0;display:grid;place-items:center;min-height:100vh}
main{background:#fff;border:1px solid #ddd;border-radius:12px;padding:28px;max-width:440px;width:calc(100% - 32px)}
h1{font-size:20px;margin:0 0 12px}p{margin:8px 0}code{direction:ltr;unicode-bidi:embed;background:#eee;padding:1px 6px;border-radius:4px}
label{display:block;margin:16px 0 6px;font-weight:600}input[type=password]{width:100%;box-sizing:border-box;padding:10px;font-size:16px;border:1px solid #888;border-radius:8px}
button{margin-top:16px;width:100%;padding:12px;font-size:16px;border:0;border-radius:8px;background:#1c1c1a;color:#fff;cursor:pointer}
.err{color:#a40000}ul{padding-inline-start:20px}@media(prefers-color-scheme:dark){body{background:#151513;color:#eee}main{background:#1f1f1c;border-color:#444}code{background:#333}input[type=password]{background:#111;color:#eee}}
</style></head><body><main>${body}</main></body></html>`);
  }

  function failPage(res, status, message) {
    page(res, status, 'ALAZAB Knowledge', `<h1>تعذّر إكمال الطلب</h1><p class="err">${escapeHtml(message)}</p><p>ارجع إلى التطبيق وأعد المحاولة.</p>`);
  }

  function redirectWith(redirectUri, params) {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
    return url.toString();
  }

  /** Validate an authorization request. Returns {fatal} | {redirectError} | {params}. */
  function validateAuthorize(source, state) {
    let clientId;
    let redirectUri;
    try {
      clientId = single(source, 'client_id');
      redirectUri = single(source, 'redirect_uri');
    } catch (error) {
      return { fatal: error.message };
    }
    const client = clientId ? state.clients[clientId] : undefined;
    if (!client || !Object.hasOwn(state.clients, clientId)) return { fatal: 'Unknown client_id' };
    if (!redirectUri || !client.redirect_uris.includes(redirectUri)) return { fatal: 'redirect_uri does not exactly match a registered URI' };

    let stateParam;
    const redirectError = (error, description) => ({ redirectError: { error, description, redirectUri, state: stateParam } });
    try {
      stateParam = single(source, 'state');
      if (stateParam !== undefined && stateParam.length > 2048) return redirectError('invalid_request', 'state is too long');
      if (single(source, 'response_type') !== 'code') return redirectError('unsupported_response_type', 'response_type must be code');
      const challenge = single(source, 'code_challenge');
      if (!challenge || !/^[A-Za-z0-9\-._~]{43,128}$/.test(challenge)) return redirectError('invalid_request', 'A valid PKCE code_challenge is required');
      if (single(source, 'code_challenge_method') !== 'S256') return redirectError('invalid_request', 'code_challenge_method must be S256');
      const requestedResource = source.resource;
      if (requestedResource !== undefined && requestedResource !== resource) {
        return redirectError('invalid_target', 'resource does not identify this MCP server');
      }
      const scopes = pickScopes(single(source, 'scope'), client);
      return { params: { clientId, redirectUri, challenge, state: stateParam, scopes, resource } , client };
    } catch (error) {
      if (error instanceof OAuthError) return redirectError(error.oauthError, error.message);
      throw error;
    }
  }

  function redirectErrorResponse(res, info) {
    noStore(res);
    res.redirect(303, redirectWith(info.redirectUri, { error: info.error, error_description: info.description, state: info.state, iss: issuer }));
  }

  /* --------------------------------------------------------------- routers */

  const wellKnown = express.Router();
  const cors = (_req, res, next) => {
    res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'content-type, mcp-protocol-version' });
    next();
  };

  const resourceMetadata = () => ({
    resource,
    authorization_servers: [issuer],
    scopes_supported: PERMISSION_SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'ALAZAB Knowledge MCP',
    resource_documentation: 'https://alazab.com/az/',
  });

  const serverMetadata = () => ({
    issuer,
    authorization_endpoint: endpoint('authorize'),
    token_endpoint: endpoint('token'),
    revocation_endpoint: endpoint('revoke'),
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_basic'],
    revocation_endpoint_auth_methods_supported: ['client_secret_basic'],
    scopes_supported: SUPPORTED_SCOPES,
    authorization_response_iss_parameter_supported: true,
    service_documentation: 'https://alazab.com/az/',
  });

  const resourcePath = new URL(resource).pathname;
  const metadataPaths = {
    resource: ['/.well-known/oauth-protected-resource', `/.well-known/oauth-protected-resource${resourcePath}`],
    server: [
      '/.well-known/oauth-authorization-server',
      `/.well-known/oauth-authorization-server${issuerPath}`,
      '/.well-known/openid-configuration',
      `/.well-known/openid-configuration${issuerPath}`,
    ],
  };
  wellKnown.use('/.well-known', cors);
  wellKnown.options('/.well-known/*', (_req, res) => res.status(204).end());
  for (const p of new Set(metadataPaths.resource)) wellKnown.get(p, (_req, res) => res.set('Cache-Control', 'public, max-age=300').json(resourceMetadata()));
  for (const p of new Set(metadataPaths.server)) wellKnown.get(p, (_req, res) => res.set('Cache-Control', 'public, max-age=300').json(serverMetadata()));

  const router = express.Router();
  const form = express.urlencoded({ extended: false, limit: '16kb' });

  router.get('/authorize', (req, res) => {
    noStore(res);
    let state;
    try {
      state = store.read();
    } catch (error) {
      log('state-error', { message: error.message });
      return failPage(res, 500, 'Authorization service is unavailable');
    }
    const checked = validateAuthorize(req.query, state);
    if (checked.fatal) return failPage(res, 400, checked.fatal);
    if (checked.redirectError) return redirectErrorResponse(res, checked.redirectError);

    const { params, client } = checked;
    const nonce = b64u(crypto.randomBytes(24));
    const token = signRequest(state, {
      cid: params.clientId, ru: params.redirectUri, cc: params.challenge, st: params.state, sc: params.scopes, rs: params.resource,
      n: b64u(sha256(nonce)), exp: Math.floor(now() / 1000) + REQUEST_TTL_S,
    });
    res.append('Set-Cookie', `az_oauth_csrf=${nonce}; HttpOnly; SameSite=Strict; Max-Age=${REQUEST_TTL_S}${secureCookie ? '; Secure' : ''}`);
    renderLogin(res, { client, params, token, error: null });
  });

  function renderLogin(res, { client, params, token, error, status = 200 }) {
    const host = new URL(params.redirectUri).host;
    const scopes = params.scopes.filter((s) => PERMISSION_SCOPES.includes(s)).map((s) => (s === SCOPE_WRITE ? 'الكتابة وتعديل ملفات المعرفة' : 'قراءة ملفات المعرفة'));
    page(res, status, 'ALAZAB Knowledge — تسجيل دخول المدير', `<h1>ربط وكيل ذكاء اصطناعي</h1>
<p>التطبيق <strong>${escapeHtml(client.name)}</strong> يطلب الوصول إلى خادم ALAZAB Knowledge.</p>
<p>سيُعاد التوجيه إلى: <code>${escapeHtml(host)}</code></p>
<ul>${scopes.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
<form method="post" action="authorize" autocomplete="off">
<input type="hidden" name="req" value="${escapeHtml(token)}">
<label for="pw">كلمة مرور المدير</label>
<input id="pw" type="password" name="password" required autofocus autocomplete="current-password" maxlength="256">
<button type="submit">تأكيد الهوية والسماح</button></form>`);
  }

  router.post('/authorize', form, async (req, res) => {
    noStore(res);
    try {
      const state = store.read();
      const body = req.body || {};
      const signed = openRequest(state, typeof body.req === 'string' ? body.req : '');
      const nonce = parseCookies(req.headers.cookie).az_oauth_csrf;
      if (!signed || !nonce || !safeEqual(b64u(sha256(nonce)), signed.n)) {
        return failPage(res, 400, 'انتهت صلاحية الطلب أو لم يتم التحقق منه');
      }
      // Re-validate against the live registry: the client or its redirect URIs may have changed.
      const checked = validateAuthorize(
        { client_id: signed.cid, redirect_uri: signed.ru, response_type: 'code', code_challenge: signed.cc, code_challenge_method: 'S256', state: signed.st, scope: signed.sc.join(' '), resource: signed.rs },
        state,
      );
      if (checked.fatal) return failPage(res, 400, checked.fatal);
      if (checked.redirectError) return redirectErrorResponse(res, checked.redirectError);
      const { params, client } = checked;

      const ip = clientIp(req);
      if (loginLimiter.blocked(ip) || globalLoginLimiter.blocked('*')) {
        log('login-blocked', { ip });
        return failPage(res, 429, 'محاولات كثيرة. حاول لاحقًا.');
      }
      const password = typeof body.password === 'string' ? body.password : '';
      if (!(await verifyPassword(password, state.admin.password_hash))) {
        loginLimiter.fail(ip);
        globalLoginLimiter.fail('*');
        log('login-failed', { ip, client_id: params.clientId });
        return renderLogin(res, { client, params, token: body.req, error: 'كلمة المرور غير صحيحة', status: 401 });
      }
      loginLimiter.clear(ip);

      const code = b64u(crypto.randomBytes(32));
      codes.set(code, {
        client_id: params.clientId, redirect_uri: params.redirectUri, challenge: params.challenge,
        scopes: params.scopes, resource: params.resource, exp: Math.floor(now() / 1000) + CODE_TTL_S,
      });
      if (codes.size > 2000) codes.delete(codes.keys().next().value);
      res.append('Set-Cookie', `az_oauth_csrf=; HttpOnly; SameSite=Strict; Max-Age=0${secureCookie ? '; Secure' : ''}`);
      log('code-issued', { client_id: params.clientId, scope: params.scopes.join(' ') });
      return res.redirect(303, redirectWith(params.redirectUri, { code, state: params.state, iss: issuer }));
    } catch (error) {
      log('authorize-error', { message: error.message });
      return failPage(res, 500, 'تعذّر إكمال الطلب');
    }
  });

  function tokenError(res, error) {
    noStore(res);
    const status = error.status || 400;
    if (status === 401) res.set('WWW-Authenticate', 'Basic realm="alazab-knowledge-oauth", charset="UTF-8"');
    if (!(error instanceof OAuthError)) {
      log('token-error', { message: error.message });
      return res.status(500).json({ error: 'server_error' });
    }
    return res.status(status).json({ error: error.oauthError, error_description: error.message });
  }

  function authenticateClient(req, state, body) {
    const credentials = parseBasic(req.headers.authorization);
    if (credentials && (body.client_secret !== undefined || body.client_assertion !== undefined)) {
      throw new OAuthError('invalid_request', 'Use exactly one client authentication method: client_secret_basic');
    }
    const ip = clientIp(req);
    if (clientLimiter.blocked(ip)) throw new OAuthError('invalid_client', 'Too many failed attempts', 401);
    const fail = (message) => {
      clientLimiter.fail(ip);
      throw new OAuthError('invalid_client', message, 401);
    };
    if (!credentials) fail('Client authentication is required (client_secret_basic)');
    if (body.client_id !== undefined && body.client_id !== credentials.id) {
      throw new OAuthError('invalid_request', 'client_id does not match the Authorization header');
    }
    const client = Object.hasOwn(state.clients, credentials.id) ? state.clients[credentials.id] : null;
    const stored = client ? client.secret_hash : hashClientSecret('x'.repeat(43));
    const good = safeEqual(hashClientSecret(credentials.secret), stored);
    if (!client || !good) fail('Invalid client credentials');
    clientLimiter.clear(ip);
    return { id: credentials.id, ...client };
  }

  function param(body, name) {
    const value = body[name];
    if (value === undefined) return undefined;
    if (typeof value !== 'string') throw new OAuthError('invalid_request', `Parameter ${name} must appear exactly once`);
    return value;
  }

  function checkResource(body, bound) {
    const value = body.resource;
    if (value !== undefined && value !== bound) throw new OAuthError('invalid_target', 'resource does not match the authorized resource');
  }

  function issueTokens(client, scopes, boundResource) {
    const refreshToken = b64u(crypto.randomBytes(32));
    const expiry = Math.floor(now() / 1000) + REFRESH_TTL_S;
    let accessToken;
    store.mutate((draft) => {
      const t = Math.floor(now() / 1000);
      for (const [key, rec] of Object.entries(draft.refresh)) if (rec.exp <= t) delete draft.refresh[key];
      draft.refresh[sha256Hex(refreshToken)] = { client_id: client.id, scope: scopes.join(' '), resource: boundResource, exp: expiry, epoch: draft.epoch };
      accessToken = mintAccessToken(draft, { issuer, resource: boundResource, clientId: client.id, scope: scopes.filter((s) => PERMISSION_SCOPES.includes(s)).join(' '), now: now() });
    });
    return {
      access_token: accessToken, token_type: 'Bearer', expires_in: ACCESS_TTL_S,
      refresh_token: refreshToken, scope: scopes.join(' '), refresh_hash: sha256Hex(refreshToken),
    };
  }

  router.post('/token', form, (req, res) => {
    try {
      if (!req.is('application/x-www-form-urlencoded')) throw new OAuthError('invalid_request', 'Content-Type must be application/x-www-form-urlencoded');
      const body = req.body || {};
      const state = store.read();
      const client = authenticateClient(req, state, body);
      const grant = param(body, 'grant_type');
      let tokens;

      if (grant === 'client_credentials') {
        if (client.id !== 'azauth') {
          throw new OAuthError(
            'unauthorized_client',
            'Machine grant is not enabled for this client'
          );
        }

        checkResource(body, resource);

        const asked = param(body, 'scope') || SCOPE_READ;
        const scopes = pickScopes(asked, client);

        if (scopes.some((scope) => scope !== SCOPE_READ)) {
          throw new OAuthError(
            'invalid_scope',
            'Machine access is restricted to knowledge:read'
          );
        }

        tokens = {
          access_token: mintAccessToken(state, {
            issuer,
            resource,
            clientId: client.id,
            scope: scopes.join(' '),
            ttl: 900,
            now: now(),
            grantType: 'client_credentials',
          }),
          token_type: 'Bearer',
          expires_in: 900,
          scope: scopes.join(' '),
        };
      } else if (grant === 'authorization_code') {
        const code = param(body, 'code');
        const record = code ? codes.get(code) : undefined;
        if (code) codes.delete(code); // single use, whatever happens next
        if (record && record.used) {
          // Replay of a redeemed code: revoke what it produced (OAuth 2.1 §4.1.3).
          store.mutate((draft) => { delete draft.refresh[record.refresh_hash]; });
          log('code-replay', { client_id: client.id });
          throw new OAuthError('invalid_grant', 'Authorization code is invalid');
        }
        if (!record || record.exp <= Math.floor(now() / 1000) || record.client_id !== client.id) throw new OAuthError('invalid_grant', 'Authorization code is invalid or expired');
        if (param(body, 'redirect_uri') !== record.redirect_uri) throw new OAuthError('invalid_grant', 'redirect_uri does not match the authorization request');
        const verifier = param(body, 'code_verifier');
        if (!verifier || !/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) throw new OAuthError('invalid_grant', 'code_verifier is missing or malformed');
        if (!safeEqual(b64u(sha256(verifier)), record.challenge)) throw new OAuthError('invalid_grant', 'PKCE verification failed');
        checkResource(body, record.resource);
        tokens = issueTokens(client, record.scopes, record.resource);
        codes.set(code, { used: true, refresh_hash: tokens.refresh_hash, exp: Math.floor(now() / 1000) + 600 });
      } else if (grant === 'refresh_token') {
        const presented = param(body, 'refresh_token');
        const hash = presented ? sha256Hex(presented) : '';
        const record = Object.hasOwn(state.refresh, hash) ? state.refresh[hash] : null;
        if (!record || record.client_id !== client.id || record.exp <= Math.floor(now() / 1000) || record.epoch !== state.epoch) {
          if (record) store.mutate((draft) => { delete draft.refresh[hash]; });
          throw new OAuthError('invalid_grant', 'Refresh token is invalid or expired');
        }
        checkResource(body, record.resource);
        const granted = record.scope.split(' ');
        const asked = param(body, 'scope');
        let scopes = granted;
        if (asked) {
          scopes = asked.split(' ').filter(Boolean);
          if (!scopes.every((s) => granted.includes(s))) throw new OAuthError('invalid_scope', 'Requested scope exceeds the original grant');
        }
        store.mutate((draft) => { delete draft.refresh[hash]; }); // rotation
        tokens = issueTokens(client, scopes, record.resource);
      } else {
        throw new OAuthError('unsupported_grant_type', 'Supported grants: authorization_code, refresh_token, client_credentials');
      }
      delete tokens.refresh_hash;
      noStore(res);
      log('token-issued', { client_id: client.id, grant, scope: tokens.scope });
      return res.json(tokens);
    } catch (error) {
      return tokenError(res, error);
    }
  });

  router.post('/revoke', form, (req, res) => {
    try {
      const body = req.body || {};
      const state = store.read();
      const client = authenticateClient(req, state, body);
      const token = param(body, 'token');
      if (token) {
        const hash = sha256Hex(token);
        if (state.refresh[hash]?.client_id === client.id) store.mutate((draft) => { delete draft.refresh[hash]; });
      }
      noStore(res);
      return res.status(200).json({});
    } catch (error) {
      return tokenError(res, error);
    }
  });

  /* --------------------------------------------------------- MCP bearer auth */

  function authenticate(req) {
    const match = /^Bearer\s+([^\s]+)$/i.exec(String(req.headers.authorization || ''));
    if (!match) throw new OAuthError(undefined, 'No access token provided', 401);
    let state;
    try {
      state = store.read();
    } catch (error) {
      log('state-error', { message: error.message });
      throw new OAuthError('invalid_token', 'Authorization service is unavailable', 401);
    }
    return verifyJwt(state, match[1], { issuer, resource, now: now() });
  }

  return {
    issuer,
    resource,
    router,
    wellKnown,
    authenticate,
    resourceMetadataUrl: `${new URL(resource).origin}/.well-known/oauth-protected-resource${resourcePath}`,
    metadata: { resource: resourceMetadata, server: serverMetadata },
    close: () => clearInterval(sweeper),
  };
}

module.exports = {
  SCOPE_READ, SCOPE_WRITE, PERMISSION_SCOPES, SUPPORTED_SCOPES, ACCESS_TTL_S,
  OAuthError, createOAuthProvider, createStateStore, initState, mintAccessToken, verifyJwt,
  hashClientSecret, generateClientSecret, generatePassword, hashPassword, verifyPassword,
  validateRedirectUri, safeEqual,
};
