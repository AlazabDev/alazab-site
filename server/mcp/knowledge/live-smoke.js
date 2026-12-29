#!/usr/bin/env node
'use strict';

/**
 * Black-box smoke test of a running Knowledge MCP (staging port or the live service).
 * Read-only: it never writes to the knowledge storage.
 *
 *   SMOKE_TOKEN=<access token> node live-smoke.js --url http://127.0.0.1:4018 --tools 9
 *
 * Get a short-lived token with:  node oauth-admin.js mint-token --scope knowledge:read --ttl 120
 */

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const base = String(opt('url', 'http://127.0.0.1:4018')).replace(/\/$/, '');
const expectedTools = Number(opt('tools', 9));
const token = process.env.SMOKE_TOKEN || '';

let failures = 0;
const check = (ok, label, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || !detail ? '' : `  -> ${detail}`}`);
  if (!ok) failures += 1;
};

async function rpc(method, params, { bearer = token, headers = {} } = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e6), method, params }),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* leave null */ }
  return { res, status: res.status, json };
}

async function main() {
  if (!token) throw new Error('SMOKE_TOKEN is required');

  const health = await (await fetch(`${base}/health`)).json();
  check(health.ok === true && health.auth === 'oauth2-local', 'health reports local OAuth', JSON.stringify(health));
  check(health.tools === expectedTools, `health reports ${expectedTools} tools`, String(health.tools));

  const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
  const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  check(prm.resource === health.resource && prm.authorization_servers?.[0] === health.issuer, 'protected-resource metadata is bound to the resource');
  check(as.issuer === health.issuer && as.authorization_response_iss_parameter_supported === true, 'RFC 9207 advertised');
  check(JSON.stringify(as.code_challenge_methods_supported) === '["S256"]', 'PKCE S256 only');
  check(JSON.stringify(as.token_endpoint_auth_methods_supported) === '["client_secret_basic"]', 'client_secret_basic only');

  const anon = await rpc('tools/list', {}, { bearer: '' });
  check(anon.status === 401 && /resource_metadata=/.test(anon.res.headers.get('www-authenticate') || ''), 'anonymous request gets 401 + resource_metadata', String(anon.status));
  const bogus = await rpc('tools/list', {}, { bearer: 'forged.token.value' });
  check(bogus.status === 401, 'forged token rejected', String(bogus.status));

  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
    const init = await rpc('initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
    check(init.status === 200 && init.json?.result?.protocolVersion === version, `initialize ${version}`, String(init.status));
  }
  const list = await rpc('tools/list', {}, { headers: { 'mcp-protocol-version': '2025-06-18' } });
  const names = (list.json?.result?.tools || []).map((t) => t.name);
  check(list.status === 200 && names.length === expectedTools, `tools/list returns ${expectedTools} tools`, names.join(','));

  const call = async (name, a) => (await rpc('tools/call', { name, arguments: a }, { headers: { 'mcp-protocol-version': '2025-06-18' } })).json?.result;
  const listing = await call('knowledge_list', {});
  check(listing && !listing.isError && listing.structuredContent?.data?.entries?.length > 0, 'knowledge_list reads the real storage', listing?.content?.[0]?.text?.slice(0, 120));
  const context = await call('knowledge_context', {});
  check(context && !context.isError, 'knowledge_context reads manifest.json', context?.content?.[0]?.text?.slice(0, 120));
  const found = await call('search', { query: 'a' });
  check(found && !found.isError, 'search runs', found?.content?.[0]?.text?.slice(0, 120));
  const traversal = await call('knowledge_read', { relative_path: '../.env' });
  check(traversal?.isError === true, 'path traversal is refused');

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll live checks passed');
  process.exitCode = failures ? 1 : 0;
}

main().catch((error) => {
  console.error(`live-smoke: ${error.message}`);
  process.exitCode = 1;
});
