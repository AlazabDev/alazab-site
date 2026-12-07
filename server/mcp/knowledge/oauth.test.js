'use strict';

/**
 * End-to-end tests of the ALAZAB Knowledge MCP: local OAuth 2.1 flow, MCP protocol
 * negotiation as sent by Claude / ChatGPT / DeepSeek-style clients, and real reads and
 * writes of all nine tools against a temporary storage root.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('./server');
const { initState, createStateStore, mintAccessToken } = require('./oauth');

const ORIGIN = 'https://api.alazab.com';
const ISSUER = `${ORIGIN}/knowledge`;
const RESOURCE = `${ORIGIN}/knowledge/mcp`;
const CLAUDE_CB = 'https://claude.ai/api/mcp/auth_callback';
const CHATGPT_CB = 'https://chatgpt.com/connector_platform_oauth_redirect';
const NINE = [
  'fetch', 'knowledge_context', 'knowledge_list', 'knowledge_mkdir', 'knowledge_move',
  'knowledge_read', 'knowledge_save_session', 'knowledge_write', 'search',
];

let tmp; let root; let stateDir; let server; let base; let creds; let store; let app;

const b64u = (b) => Buffer.from(b).toString('base64url');
const basic = (id, secret) => 'Basic ' + Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString('base64');
const pkce = () => {
  const verifier = b64u(crypto.randomBytes(48));
  return { verifier, challenge: b64u(crypto.createHash('sha256').update(verifier).digest()) };
};

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'az-oauth-test-'));
  root = path.join(tmp, 'az');
  stateDir = path.join(tmp, 'state');
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, 'manifest.json'), '{"portal":"test"}');
  await fs.mkdir(path.join(root, 'docs'));
  await fs.writeFile(path.join(root, 'docs', 'hello.md'), 'مرحبا hello knowledge');
  creds = await initState(stateDir, { clientId: 'test-agents', clientName: 'Test agents', redirectUris: [CLAUDE_CB, CHATGPT_CB] });
  store = createStateStore(stateDir);
  app = createApp({ port: 0, host: '127.0.0.1', publicOrigin: ORIGIN, resource: RESOURCE, root, writable: true, stateDir, allowedOrigins: ['https://claude.ai'] }, { log: () => {} });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  app.locals.close();
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(tmp, { recursive: true, force: true });
});

/* ---------------------------------------------------------------- helpers */

async function authorize({ redirect_uri = CLAUDE_CB, scope, resource = RESOURCE, state = 'st-' + crypto.randomUUID(), challenge, password = creds.adminPassword, client_id = creds.clientId, extra = {} } = {}) {
  const pair = pkce();
  const query = new URLSearchParams({ response_type: 'code', client_id, redirect_uri, state, code_challenge: challenge ?? pair.challenge, code_challenge_method: 'S256', ...extra });
  if (scope) query.set('scope', scope);
  if (resource) query.set('resource', resource);
  const page = await fetch(`${base}/oauth/authorize?${query}`, { redirect: 'manual' });
  if (page.status !== 200) return { page, pair, state };
  const html = await page.text();
  const req = /name="req" value="([^"]+)"/.exec(html)[1];
  const cookie = page.headers.getSetCookie()[0].split(';')[0];
  const post = await fetch(`${base}/oauth/authorize`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams({ req, password }),
  });
  return { page, post, pair, state, req, cookie };
}

async function token(params, { auth = basic(creds.clientId, creds.clientSecret), type = 'application/x-www-form-urlencoded' } = {}) {
  const headers = { 'content-type': type };
  if (auth) headers.authorization = auth;
  const res = await fetch(`${base}/oauth/token`, { method: 'POST', headers, body: new URLSearchParams(params).toString() });
  return { res, json: await res.json() };
}

async function fullFlow(opts = {}) {
  const flow = await authorize(opts);
  assert.equal(flow.post.status, 303, 'authorization must redirect');
  const location = new URL(flow.post.headers.get('location'));
  const code = location.searchParams.get('code');
  const exchanged = await token({ grant_type: 'authorization_code', code, redirect_uri: opts.redirect_uri ?? CLAUDE_CB, code_verifier: flow.pair.verifier, resource: RESOURCE });
  return { ...flow, location, code, ...exchanged };
}

let rpcId = 100;
async function rpc(method, params, { bearer, headers = {}, raw } = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...headers },
    body: raw ?? JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const text = await res.text();
  return { res, status: res.status, json: text ? JSON.parse(text) : null };
}

async function call(name, args, bearer) {
  const { json, status } = await rpc('tools/call', { name, arguments: args }, { bearer, headers: { 'mcp-protocol-version': '2025-11-25' } });
  return { status, result: json.result, error: json.error, data: json.result?.structuredContent?.data, text: json.result?.content?.[0]?.text };
}

let accessCache;
async function adminToken() {
  accessCache ||= (await fullFlow()).json.access_token;
  return accessCache;
}

/* -------------------------------------------------------------- discovery */

test('health and discovery documents', async () => {
  const health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.tools, 9);
  assert.equal(health.auth, 'oauth2-local');

  const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/knowledge/mcp`)).json();
  assert.equal(prm.resource, RESOURCE);
  assert.deepEqual(prm.authorization_servers, [ISSUER]);

  for (const p of ['/.well-known/oauth-authorization-server/knowledge', '/.well-known/oauth-authorization-server', '/.well-known/openid-configuration/knowledge', '/.well-known/openid-configuration']) {
    const res = await fetch(base + p);
    assert.equal(res.status, 200, p);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const meta = await res.json();
    assert.equal(meta.issuer, ISSUER);
    assert.equal(meta.authorization_endpoint, `${ISSUER}/oauth/authorize`);
    assert.equal(meta.token_endpoint, `${ISSUER}/oauth/token`);
    assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
    assert.deepEqual(meta.token_endpoint_auth_methods_supported, ['client_secret_basic']);
    assert.equal(meta.authorization_response_iss_parameter_supported, true);
    assert.deepEqual(meta.response_types_supported, ['code']);
    assert.equal(meta.registration_endpoint, undefined);
  }
});

test('unauthenticated MCP access is refused with an OAuth challenge', async () => {
  for (const method of ['POST', 'GET', 'DELETE']) {
    const res = await fetch(`${base}/mcp`, { method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? '{"jsonrpc":"2.0","id":1,"method":"initialize"}' : undefined });
    assert.equal(res.status, 401, method);
    const challenge = res.headers.get('www-authenticate');
    assert.match(challenge, /^Bearer /);
    assert.ok(challenge.includes(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/knowledge/mcp"`));
    assert.ok(challenge.includes('scope="knowledge:read knowledge:write"'));
  }
  const bad = await rpc('tools/list', {}, { bearer: 'not.a.jwt' });
  assert.equal(bad.status, 401);
  assert.match(bad.res.headers.get('www-authenticate'), /error="invalid_token"/);
});

/* -------------------------------------------------------------- authorize */

test('redirect URI must match a registered URI literally', async () => {
  const variants = [
    CLAUDE_CB + '/', CLAUDE_CB.toUpperCase(), CLAUDE_CB + '?x=1', CLAUDE_CB.replace('https', 'http'),
    'https://claude.ai/api/mcp/auth_callback#frag', 'https://evil.example/cb', 'https://claude.ai.evil.example/api/mcp/auth_callback', '',
  ];
  for (const redirect_uri of variants) {
    const { page } = await authorize({ redirect_uri });
    assert.equal(page.status, 400, `must not redirect for: ${redirect_uri}`);
    assert.equal(page.headers.get('location'), null);
  }
  const unknown = await authorize({ client_id: 'nobody' });
  assert.equal(unknown.page.status, 400);
});

test('PKCE S256 is mandatory and errors carry the RFC 9207 iss parameter', async () => {
  const plain = await fetch(`${base}/oauth/authorize?` + new URLSearchParams({ response_type: 'code', client_id: creds.clientId, redirect_uri: CLAUDE_CB, state: 'abc', code_challenge: pkce().challenge, code_challenge_method: 'plain', resource: RESOURCE }), { redirect: 'manual' });
  assert.equal(plain.status, 303);
  const loc = new URL(plain.headers.get('location'));
  assert.equal(loc.searchParams.get('error'), 'invalid_request');
  assert.equal(loc.searchParams.get('state'), 'abc');
  assert.equal(loc.searchParams.get('iss'), ISSUER);

  const none = await fetch(`${base}/oauth/authorize?` + new URLSearchParams({ response_type: 'code', client_id: creds.clientId, redirect_uri: CLAUDE_CB, state: 's' }), { redirect: 'manual' });
  assert.equal(new URL(none.headers.get('location')).searchParams.get('error'), 'invalid_request');

  const wrongResource = await authorize({ resource: 'https://api.alazab.com/other/mcp' });
  const wr = new URL(wrongResource.page.headers.get('location'));
  assert.equal(wr.searchParams.get('error'), 'invalid_target');
  assert.equal(wr.searchParams.get('iss'), ISSUER);

  const badScope = await authorize({ scope: 'admin' });
  assert.equal(new URL(badScope.page.headers.get('location')).searchParams.get('error'), 'invalid_scope');

  const badType = await authorize({ extra: { response_type: 'token' } });
  assert.equal(new URL(badType.page.headers.get('location')).searchParams.get('error'), 'unsupported_response_type');
});

test('administrator identity is verified before any code is issued', async () => {
  const wrong = await authorize({ password: 'wrong-password' });
  assert.equal(wrong.post.status, 401);
  assert.equal(wrong.post.headers.get('location'), null);

  // Missing CSRF cookie: a forged cross-site POST must not be accepted even with the right password.
  const good = await authorize({});
  assert.equal(good.post.status, 303);
  const forged = await fetch(`${base}/oauth/authorize`, {
    method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ req: good.req, password: creds.adminPassword }),
  });
  assert.equal(forged.status, 400);

  const tampered = await fetch(`${base}/oauth/authorize`, {
    method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: good.cookie },
    body: new URLSearchParams({ req: good.req.slice(0, -2) + 'AA', password: creds.adminPassword }),
  });
  assert.equal(tampered.status, 400);
});

test('failed logins are rate limited', async () => {
  // Uses its own app so the shared limiter state of the other tests is untouched.
  const t2 = await fs.mkdtemp(path.join(os.tmpdir(), 'az-oauth-rl-'));
  const c = await initState(path.join(t2, 's'), { clientId: 'rl-client', redirectUris: [CLAUDE_CB] });
  const a = createApp({ port: 0, host: '127.0.0.1', publicOrigin: ORIGIN, resource: RESOURCE, root, writable: false, stateDir: path.join(t2, 's'), allowedOrigins: [] }, { log: () => {} });
  const s = await new Promise((resolve) => { const l = a.listen(0, '127.0.0.1', () => resolve(l)); });
  const b = `http://127.0.0.1:${s.address().port}`;
  try {
    const statuses = [];
    for (let i = 0; i < 7; i += 1) {
      const q = new URLSearchParams({ response_type: 'code', client_id: c.clientId, redirect_uri: CLAUDE_CB, code_challenge: pkce().challenge, code_challenge_method: 'S256', resource: RESOURCE });
      const page = await fetch(`${b}/oauth/authorize?${q}`);
      const html = await page.text();
      const post = await fetch(`${b}/oauth/authorize`, {
        method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: page.headers.getSetCookie()[0].split(';')[0] },
        body: new URLSearchParams({ req: /name="req" value="([^"]+)"/.exec(html)[1], password: 'nope' + i }),
      });
      statuses.push(post.status);
    }
    assert.deepEqual(statuses.slice(0, 5), [401, 401, 401, 401, 401]);
    assert.equal(statuses[5], 429);
  } finally {
    a.locals.close();
    await new Promise((resolve) => s.close(resolve));
    await fs.rm(t2, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ token */

test('authorization code flow: PKCE, iss, client_secret_basic and resource-bound tokens', async () => {
  const flow = await fullFlow({ scope: 'knowledge:read knowledge:write', state: 'state-123' });
  assert.equal(flow.location.origin + flow.location.pathname, CLAUDE_CB);
  assert.equal(flow.location.searchParams.get('state'), 'state-123');
  assert.equal(flow.location.searchParams.get('iss'), ISSUER);
  assert.equal(flow.res.status, 200);
  assert.equal(flow.res.headers.get('cache-control'), 'no-store');
  assert.equal(flow.json.token_type, 'Bearer');
  assert.equal(flow.json.expires_in, 3600);
  assert.ok(flow.json.refresh_token);
  assert.equal(flow.json.scope, 'knowledge:read knowledge:write');

  const [h, p] = flow.json.access_token.split('.').slice(0, 2).map((x) => JSON.parse(Buffer.from(x, 'base64url')));
  assert.equal(h.alg, 'HS256');
  assert.equal(p.aud, RESOURCE);
  assert.equal(p.iss, ISSUER);
  assert.equal(p.client_id, creds.clientId);

  // ChatGPT redirect and a state-less request also work.
  const gpt = await fullFlow({ redirect_uri: CHATGPT_CB, state: undefined });
  assert.equal(gpt.res.status, 200);
  assert.ok(gpt.location.searchParams.get('iss'));

  // resource omitted by the client is still bound to this server.
  const noResource = await fullFlow({ resource: null });
  assert.equal(JSON.parse(Buffer.from(noResource.json.access_token.split('.')[1], 'base64url')).aud, RESOURCE);
});

test('token endpoint rejects bad credentials, bad PKCE, replays and mismatches', async () => {
  const fresh = async () => {
    const flow = await authorize({});
    const code = new URL(flow.post.headers.get('location')).searchParams.get('code');
    return { flow, code, base: { grant_type: 'authorization_code', code, redirect_uri: CLAUDE_CB, code_verifier: flow.pair.verifier, resource: RESOURCE } };
  };

  let f = await fresh();
  let r = await token(f.base, { auth: basic(creds.clientId, 'wrong-secret') });
  assert.equal(r.res.status, 401);
  assert.equal(r.json.error, 'invalid_client');
  assert.match(r.res.headers.get('www-authenticate'), /^Basic/);

  r = await token(f.base, { auth: null });
  assert.equal(r.res.status, 401);

  r = await token({ ...f.base, client_id: creds.clientId, client_secret: creds.clientSecret }, { auth: null });
  assert.equal(r.res.status, 401, 'client_secret_post is not supported');
  r = await token({ ...f.base, client_secret: creds.clientSecret });
  assert.equal(r.json.error, 'invalid_request');

  f = await fresh();
  r = await token({ ...f.base, code_verifier: pkce().verifier });
  assert.equal(r.json.error, 'invalid_grant');
  r = await token(f.base);
  assert.equal(r.json.error, 'invalid_grant', 'a code is consumed by a failed attempt');

  f = await fresh();
  r = await token({ ...f.base, redirect_uri: CHATGPT_CB });
  assert.equal(r.json.error, 'invalid_grant');

  f = await fresh();
  r = await token({ ...f.base, resource: 'https://api.alazab.com/other' });
  assert.equal(r.json.error, 'invalid_target');

  f = await fresh();
  r = await token(f.base, { type: 'application/json' });
  assert.equal(r.json.error, 'invalid_request');

  f = await fresh();
  r = await token({ grant_type: 'password', username: 'a', password: 'b' });
  assert.equal(r.json.error, 'unsupported_grant_type');

  // Replay: the second redemption fails and revokes the tokens of the first.
  f = await fresh();
  const first = await token(f.base);
  assert.equal(first.res.status, 200);
  const replay = await token(f.base);
  assert.equal(replay.json.error, 'invalid_grant');
  const afterReplay = await token({ grant_type: 'refresh_token', refresh_token: first.json.refresh_token });
  assert.equal(afterReplay.json.error, 'invalid_grant');
});

test('refresh tokens rotate and keep the resource binding', async () => {
  const flow = await fullFlow();
  const rotated = await token({ grant_type: 'refresh_token', refresh_token: flow.json.refresh_token, resource: RESOURCE });
  assert.equal(rotated.res.status, 200);
  assert.notEqual(rotated.json.refresh_token, flow.json.refresh_token);
  assert.equal(JSON.parse(Buffer.from(rotated.json.access_token.split('.')[1], 'base64url')).aud, RESOURCE);
  const old = await token({ grant_type: 'refresh_token', refresh_token: flow.json.refresh_token });
  assert.equal(old.json.error, 'invalid_grant');
  const wrongResource = await token({ grant_type: 'refresh_token', refresh_token: rotated.json.refresh_token, resource: 'https://x.example' });
  assert.equal(wrongResource.json.error, 'invalid_target');
  const escalate = await fullFlow({ scope: 'knowledge:read' });
  const up = await token({ grant_type: 'refresh_token', refresh_token: escalate.json.refresh_token, scope: 'knowledge:read knowledge:write' });
  assert.equal(up.json.error, 'invalid_scope');
});

/* ---------------------------------------------------------- token forgery */

test('forged, expired, wrong-audience and revoked tokens are rejected', async () => {
  const state = store.read();
  const good = mintAccessToken(state, { issuer: ISSUER, resource: RESOURCE, clientId: creds.clientId, scope: 'knowledge:read' });
  assert.equal((await rpc('tools/list', {}, { bearer: good })).status, 200);

  const expired = mintAccessToken(state, { issuer: ISSUER, resource: RESOURCE, clientId: creds.clientId, scope: 'knowledge:read', now: Date.now() - 7200_000 });
  assert.equal((await rpc('tools/list', {}, { bearer: expired })).status, 401);

  const wrongAud = mintAccessToken(state, { issuer: ISSUER, resource: 'https://api.alazab.com/other/mcp', clientId: creds.clientId, scope: 'knowledge:read' });
  assert.equal((await rpc('tools/list', {}, { bearer: wrongAud })).status, 401);

  const wrongIssuer = mintAccessToken(state, { issuer: 'https://evil.example', resource: RESOURCE, clientId: creds.clientId, scope: 'knowledge:read' });
  assert.equal((await rpc('tools/list', {}, { bearer: wrongIssuer })).status, 401);

  const [h, p, s] = good.split('.');
  const noneHeader = b64u(JSON.stringify({ alg: 'none', typ: 'at+jwt' }));
  assert.equal((await rpc('tools/list', {}, { bearer: `${noneHeader}.${p}.` })).status, 401);
  assert.equal((await rpc('tools/list', {}, { bearer: `${noneHeader}.${p}.${s}` })).status, 401);
  const escalated = b64u(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url')), scope: 'knowledge:read knowledge:write' }));
  assert.equal((await rpc('tools/list', {}, { bearer: `${h}.${escalated}.${s}` })).status, 401, 'payload tampering breaks the signature');

  const foreignKey = crypto.createHmac('sha256', crypto.randomBytes(32)).update(`${h}.${p}`).digest();
  assert.equal((await rpc('tools/list', {}, { bearer: `${h}.${p}.${b64u(foreignKey)}` })).status, 401);

  const unknownClient = mintAccessToken(state, { issuer: ISSUER, resource: RESOURCE, clientId: 'ghost', scope: 'knowledge:read' });
  assert.equal((await rpc('tools/list', {}, { bearer: unknownClient })).status, 401);
});

/* ------------------------------------------------- protocol negotiation */

test('protocol negotiation works for Claude, ChatGPT and DeepSeek style clients (no HTTP 400)', async () => {
  const bearer = await adminToken();
  const init = (version, headers = {}) => rpc('initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'client', version: '1' } }, { bearer, headers });

  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
    const r = await init(version);
    assert.equal(r.status, 200, version);
    assert.equal(r.json.result.protocolVersion, version);
    assert.ok(r.json.result.capabilities.tools);
  }
  const future = await init('2030-01-01');
  assert.equal(future.status, 200);
  assert.equal(future.json.result.protocolVersion, '2025-11-25');
  assert.equal((await init('2024-11-05', { 'mcp-protocol-version': '1999-01-01' })).status, 200, 'initialize ignores the header');
  assert.equal((await rpc('initialize', {}, { bearer })).status, 200, 'missing protocolVersion');

  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', undefined]) {
    const headers = version ? { 'mcp-protocol-version': version } : {};
    const r = await rpc('tools/list', {}, { bearer, headers });
    assert.equal(r.status, 200, `tools/list with ${version}`);
    assert.equal(r.json.result.tools.length, 9);
  }
  assert.equal((await rpc('tools/list', {}, { bearer, headers: { 'mcp-protocol-version': 'bogus' } })).status, 400);

  // Different Accept / Content-Type combinations.
  for (const headers of [{ accept: 'application/json' }, { accept: '*/*' }, { accept: 'text/event-stream, application/json' }, { 'content-type': 'application/json; charset=utf-8' }, { 'content-type': 'text/plain' }]) {
    const r = await rpc('ping', {}, { bearer, headers });
    assert.equal(r.status, 200, JSON.stringify(headers));
  }

  // Notifications and client responses: 202, empty body.
  for (const body of [{ jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }, { jsonrpc: '2.0', id: 7, result: {} }]) {
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}`, 'mcp-protocol-version': '2025-06-18' }, body: JSON.stringify(body) });
    assert.equal(res.status, 202);
    assert.equal(await res.text(), '');
  }

  // JSON-RPC batch (2025-03-26 style).
  const batch = await rpc(null, null, { bearer, raw: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }]) });
  assert.equal(batch.status, 200);
  assert.equal(batch.json.length, 2);

  // Optional capabilities some clients probe regardless of what is declared.
  for (const method of ['resources/list', 'resources/templates/list', 'prompts/list']) assert.equal((await rpc(method, {}, { bearer })).status, 200, method);
  const unknown = await rpc('completion/complete', {}, { bearer });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.json.error.code, -32601);

  // Real protocol errors keep returning 400.
  assert.equal((await rpc(null, null, { bearer, raw: '{not json' })).status, 400);
  assert.equal((await rpc(null, null, { bearer, raw: '[]' })).status, 400);
  assert.equal((await rpc(null, null, { bearer, raw: '{"foo":1}' })).status, 400);
});

test('browser origins are checked', async () => {
  const bearer = await adminToken();
  const blocked = await rpc('ping', {}, { bearer, headers: { origin: 'https://evil.example' } });
  assert.equal(blocked.status, 403);
  const allowed = await rpc('ping', {}, { bearer, headers: { origin: 'https://claude.ai' } });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.res.headers.get('access-control-allow-origin'), 'https://claude.ai');
  const preflight = await fetch(`${base}/mcp`, { method: 'OPTIONS', headers: { origin: 'https://claude.ai', 'access-control-request-method': 'POST' } });
  assert.equal(preflight.status, 204);
});

/* -------------------------------------------------------------- the tools */

test('all nine tools are exposed with unchanged names and scope declarations', async () => {
  const bearer = await adminToken();
  const { json } = await rpc('tools/list', {}, { bearer });
  assert.deepEqual(json.result.tools.map((t) => t.name).sort(), NINE);
  for (const tool of json.result.tools) {
    const write = tool.annotations.readOnlyHint === false;
    assert.deepEqual(tool.securitySchemes, [{ type: 'oauth2', scopes: [write ? 'knowledge:write' : 'knowledge:read'] }], tool.name);
  }
  assert.equal(json.result.tools.filter((t) => t.annotations.readOnlyHint === false).length, 4);
});

test('read tools work end to end', async () => {
  const bearer = await adminToken();
  const context = await call('knowledge_context', {}, bearer);
  assert.equal(context.status, 200);
  assert.equal(context.data.manifest.text, '{"portal":"test"}');

  const list = await call('knowledge_list', {}, bearer);
  assert.deepEqual(list.data.entries.map((e) => e.name), ['docs', 'manifest.json']);

  const read = await call('knowledge_read', { relative_path: 'docs/hello.md' }, bearer);
  assert.equal(read.data.text, 'مرحبا hello knowledge');

  const found = await call('search', { query: 'knowledge' }, bearer);
  assert.equal(found.data.results[0].id, 'docs/hello.md');

  const fetched = await call('fetch', { id: 'docs/hello.md' }, bearer);
  assert.equal(fetched.data.text, 'مرحبا hello knowledge');

  for (const bad of [{ relative_path: '../etc/passwd' }, { relative_path: '/etc/passwd' }, { relative_path: 'docs/../manifest.json' }, { relative_path: '.env' }]) {
    const denied = await call('knowledge_read', bad, bearer);
    assert.equal(denied.result.isError, true, JSON.stringify(bad));
    assert.ok(!denied.text.includes(root), 'server paths must not leak');
  }
  assert.equal((await call('knowledge_read', { relative_path: 'docs/hello.md', limit: 'x' }, bearer)).result.isError, true);
  assert.equal((await call('knowledge_read', {}, bearer)).result.isError, true);
  assert.equal((await call('knowledge_read', { relative_path: 'a.md', extra: 1 }, bearer)).result.isError, true);
  assert.equal((await rpc('tools/call', { name: 'nope', arguments: {} }, { bearer })).json.error.code, -32602);
});

test('write tools work end to end and persist to the storage root', async () => {
  const bearer = await adminToken();

  const mk = await call('knowledge_mkdir', { relative_path: 'notes/2026', publish_safe: true }, bearer);
  assert.equal(mk.data.ok, true);
  assert.ok((await fs.stat(path.join(root, 'notes/2026'))).isDirectory());

  const created = await call('knowledge_write', { relative_path: 'notes/2026/a.md', content: '# أول\nhello', publish_safe: true }, bearer);
  assert.equal(created.data.ok, true);
  assert.equal(await fs.readFile(path.join(root, 'notes/2026/a.md'), 'utf8'), '# أول\nhello');

  const again = await call('knowledge_write', { relative_path: 'notes/2026/a.md', content: 'x', publish_safe: true }, bearer);
  assert.equal(again.result.isError, true, 'overwrite needs an explicit flag');
  const over = await call('knowledge_write', { relative_path: 'notes/2026/a.md', content: 'v2', overwrite: true, publish_safe: true }, bearer);
  assert.equal(over.data.ok, true);
  assert.equal((await call('knowledge_read', { relative_path: 'notes/2026/a.md' }, bearer)).data.text, 'v2');

  assert.equal((await call('knowledge_write', { relative_path: 'notes/b.md', content: 'x', publish_safe: false }, bearer)).result.isError, true);
  assert.equal((await call('knowledge_write', { relative_path: '../escape.md', content: 'x', publish_safe: true }, bearer)).result.isError, true);
  assert.equal((await call('knowledge_write', { relative_path: 'notes/a.exe', content: 'x', publish_safe: true }, bearer)).result.isError, true);
  await assert.rejects(fs.stat(path.join(tmp, 'escape.md')));

  const moved = await call('knowledge_move', { source_path: 'notes/2026/a.md', destination_path: 'notes/moved.md', publish_safe: true }, bearer);
  assert.equal(moved.data.ok, true);
  await assert.rejects(fs.stat(path.join(root, 'notes/2026/a.md')));
  assert.equal(await fs.readFile(path.join(root, 'notes/moved.md'), 'utf8'), 'v2');
  assert.equal((await call('knowledge_move', { source_path: 'notes/moved.md', destination_path: 'manifest.json', publish_safe: true }, bearer)).result.isError, true, 'no overwrite on move');

  const saved = await call('knowledge_save_session', { content: '# Session\nVerified', publish_safe: true }, bearer);
  assert.ok(saved.data.id);
  assert.equal((await call('knowledge_context', {}, bearer)).data.latest.text, '# Session\nVerified\n');
  assert.equal((await call('knowledge_save_session', { content: 'x', publish_safe: false }, bearer)).result.isError, true);
});

test('scopes are enforced: a read-only token cannot write', async () => {
  const flow = await fullFlow({ scope: 'knowledge:read' });
  assert.equal(flow.json.scope, 'knowledge:read');
  const bearer = flow.json.access_token;

  assert.equal((await call('knowledge_list', {}, bearer)).status, 200);
  const denied = await call('knowledge_write', { relative_path: 'ro.md', content: 'x', publish_safe: true }, bearer);
  assert.equal(denied.status, 403);
  assert.equal(denied.result.isError, true);
  await assert.rejects(fs.stat(path.join(root, 'ro.md')));
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'knowledge_mkdir', arguments: { relative_path: 'ro', publish_safe: true } } }) });
  assert.match(res.headers.get('www-authenticate'), /error="insufficient_scope"/);
});

test('revoking every token invalidates previously issued access and refresh tokens', async () => {
  const flow = await fullFlow();
  assert.equal((await rpc('ping', {}, { bearer: flow.json.access_token })).status, 200);
  store.mutate((s) => { s.epoch += 1; s.refresh = {}; });
  assert.equal((await rpc('ping', {}, { bearer: flow.json.access_token })).status, 401);
  assert.equal((await token({ grant_type: 'refresh_token', refresh_token: flow.json.refresh_token })).json.error, 'invalid_grant');
  accessCache = undefined; // later tests mint a new one
});

test('the state file refuses to load when it is readable by other users', async () => {
  const dir = await fs.mkdtemp(path.join(tmp, 'perm-'));
  await initState(dir, { clientId: 'perm-test', redirectUris: [CLAUDE_CB] });
  await fs.chmod(path.join(dir, 'oauth.json'), 0o644);
  assert.throws(() => createStateStore(dir).read(), /must be private/);
});


/* AZAUTH_MACHINE_GRANT_TEST_V1 */

test('AzAuth machine grant: isolated read-only service identity', async () => {
  const { hashClientSecret, verifyJwt } = require('./oauth');
  const secret = crypto.randomBytes(32).toString('base64url');

  store.mutate(draft => {
    draft.clients.azauth = {
      name: 'AzAuth test',
      secret_hash: hashClientSecret(secret),
      redirect_uris: [],
      scopes: ['knowledge:read', 'knowledge:write'],
    };
  });

  const auth = basic('azauth', secret);

  const request = {
    grant_type: 'client_credentials',
    scope: 'knowledge:read',
    resource: RESOURCE,
  };

  const issued = await token(request, { auth });

  assert.equal(issued.res.status, 200);
  assert.ok(issued.json.access_token);
  assert.equal(issued.json.token_type, 'Bearer');
  assert.equal(issued.json.expires_in, 900);
  assert.equal(issued.json.scope, 'knowledge:read');
  assert.equal(issued.json.refresh_token, undefined);

  const claims = verifyJwt(
    store.read(),
    issued.json.access_token,
    { issuer: ISSUER, resource: RESOURCE }
  );

  assert.equal(claims.sub, 'service:azauth');
  assert.equal(claims.clientId, 'azauth');
  assert.ok(claims.scopes.has('knowledge:read'));
  assert.ok(!claims.scopes.has('knowledge:write'));

  const bearer = issued.json.access_token;

  const listed = await rpc(
    'tools/list', {}, { bearer }
  );

  assert.equal(listed.status, 200);
  assert.ok(Array.isArray(listed.json.result.tools));

  const read = await call(
    'knowledge_context', {}, bearer
  );

  assert.equal(read.status, 200);
  assert.ok(read.result);
  assert.notEqual(read.result.isError, true);
  assert.ok(!read.error);

  for (const scope of [
    'knowledge:write',
    'knowledge:read knowledge:write',
    'offline_access'
  ]) {
    const denied = await token(
      { ...request, scope }, { auth }
    );

    assert.equal(denied.res.status, 400);
    assert.equal(denied.json.error, 'invalid_scope');
    assert.equal(denied.json.access_token, undefined);
  }

  const wrongResource = await token(
    { ...request, resource: 'https://example.invalid' },
    { auth }
  );

  assert.equal(wrongResource.json.error, 'invalid_target');

  const wrongSecret = await token(request, {
    auth: basic('azauth', 'invalid-secret')
  });

  assert.equal(wrongSecret.res.status, 401);

  const otherClient = await token(request);

  assert.equal(otherClient.res.status, 400);
  assert.equal(otherClient.json.error, 'unauthorized_client');

  const refreshAttempt = await token({
    grant_type: 'refresh_token',
    refresh_token: 'invalid-machine-refresh-token',
  }, { auth });

  assert.equal(refreshAttempt.json.error, 'invalid_grant');

  const write = await call(
    'knowledge_write',
    {
      path: 'machine-test.md',
      content: 'must not be written',
    },
    bearer
  );

  assert.ok(
    write.status >= 400 ||
    write.error ||
    write.result?.isError,
    'Machine token must not write'
  );

  await assert.rejects(
    fs.stat(path.join(root, 'machine-test.md')),
    { code: 'ENOENT' }
  );

  store.mutate(draft => {
    delete draft.clients.azauth;
  });

  assert.throws(() => verifyJwt(
    store.read(),
    bearer,
    { issuer: ISSUER, resource: RESOURCE }
  ));

});
