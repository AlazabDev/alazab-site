'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { makeShutdown } = require('../../lib/runtime');

const ROOT = path.join(__dirname, 'source');
const CATALOG = path.join(ROOT, 'catalog.json');
const EXPECTED_HASH = '6acfef4ea32ae017b3fcf7d55d419418cb94b38899d61567f28ebb910e157c60';

function verifyCatalog() {
  const hash = crypto.createHash('sha256').update(fs.readFileSync(CATALOG)).digest('hex');
  const { COVERAGE } = require('./source/index.ts');
  if (COVERAGE.operations !== 301 || COVERAGE.modules !== 70 ||
      Number(process.env.DAFTRA_OPENAPI_EXPECT_OPERATIONS || 301) !== COVERAGE.operations ||
      (process.env.DAFTRA_OPENAPI_STRICT_HASH !== 'false' && hash !== EXPECTED_HASH)) {
    throw new Error('Daftra source catalog verification failed');
  }
  return { ...COVERAGE, hash };
}

function status() {
  let tenant = false;
  try {
    const url = new URL(process.env.DAFTRA_BASE_URL || `https://${process.env.DAFTRA_SUBDOMAIN || ''}.daftra.com`);
    tenant = url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      url.pathname === '/' && !url.search && !url.hash && /^[a-z0-9-]+\.daftra\.com$/i.test(url.hostname);
  } catch { /* not configured */ }
  const key = Boolean(process.env.MCP_DAFTRA_API_KEY || process.env.MCP_ACCESS_KEY);
  const credential = Boolean((process.env.DAFTRA_AUTH_MODE || 'apikey').toLowerCase() === 'bearer'
    ? process.env.DAFTRA_ACCESS_TOKEN : process.env.DAFTRA_API_KEY);
  return { service: 'alazab-daftra-mcp', alive: true, ready: key && tenant && credential,
    provider_tested: false, operations: 301, modules: 70, write_enabled: process.env.ENABLE_WRITE_TOOLS === 'true' && Boolean(process.env.DAFTRA_WRITE_ALLOWLIST) };
}

function createServer() {
  verifyCatalog();
  const { handleRequest } = require('./source/index.ts');
  return http.createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const route = (req.url || '').split('?')[0];
    if (req.method === 'GET' && ['/healthz', '/health'].includes(route)) return json(200, status());
    if (route !== '/mcp') return json(404, { error: 'Not found' });
    if (!['POST', 'GET', 'OPTIONS'].includes(req.method)) return json(405, { error: 'Method not allowed' });
    const expected = process.env.MCP_DAFTRA_API_KEY || process.env.MCP_ACCESS_KEY || '';
    const provided = req.headers['x-mcp-key'] || req.headers['x-api-key'] || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const a = Buffer.from(String(provided || '')), b = Buffer.from(expected);
    if (req.method !== 'OPTIONS' && (!expected || a.length !== b.length || !crypto.timingSafeEqual(a,b))) return json(401, { error: 'Unauthorized' });
    if (Number(req.headers['content-length']) > 1048576) return json(413, { error: 'Payload too large' });
    let n = 0; const chunks = [];
    try {
      for await (const chunk of req) {
        n += chunk.length;
        if (n > 1048576) { json(413, { error: 'Payload too large' }); req.destroy(); return; }
        chunks.push(chunk);
      }
      const request = new Request('http://127.0.0.1/mcp', { method: req.method, headers: req.headers,
        ...(req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}) });
      const result = await handleRequest(request);
      // MCP is intended for authenticated clients. Do not advertise cross-origin wildcard.
      for (const [k,v] of result.headers) if (!k.startsWith('access-control-')) res.setHeader(k,v);
      res.writeHead(result.status);
      res.end(Buffer.from(await result.arrayBuffer()));
    } catch { if (!res.headersSent) json(500, { error: 'Internal error' }); else res.end(); }
  });
}

if (require.main === module) {
  try {
    const env = path.join(__dirname, '../../.env');
    if (fs.existsSync(env)) process.loadEnvFile(env);
    const host = process.env.MCP_DAFTRA_HOST || '127.0.0.1';
    if (host !== '127.0.0.1') throw new Error('Daftra MCP must bind to loopback');
    const port = Number(process.env.MCP_DAFTRA_PORT || 4007);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('Invalid Daftra port');
    const server = createServer();
    const { shutdown } = makeShutdown(server, { timeoutMs: 4000 });
    server.on('error', error => { console.error('[daftra][listen]', error.code); process.exit(78); });
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    server.listen(port, host, () => console.log('Daftra MCP listening on loopback port', port));
  } catch (error) { console.error('[daftra][boot]', error.message); process.exitCode = 78; }
}
module.exports = { createServer, verifyCatalog, status };
