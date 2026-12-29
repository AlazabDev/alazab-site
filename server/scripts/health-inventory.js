'use strict';
// Read-only local probes; no credentials, writes or restarts.
const { apps } = require('../ecosystem.config');
const portKeys = {
  'alazab-knowledge-mcp': 'KNOWLEDGE_MCP_PORT',
  'alazab-api': 'PORT',
  'alazab-mcp': 'MCP_PORT',
  'alazab-openai-mcp': 'OPENAI_MCP_PORT',
  'alazab-daftra-mcp': 'MCP_DAFTRA_PORT',
  'alazab-central-webhook': 'CENTRAL_WEBHOOK_PORT',
};
const services = apps.map((app) => ({
  name: app.name,
  port: Number(process.env[portKeys[app.name]] || app.env_production[portKeys[app.name]]),
  route: app.name === 'alazab-daftra-mcp' ? 'healthz' : 'health',
}));
services.push({ name: 'alazab-api-readiness', port: Number(process.env.PORT || 3004), route: 'ready' });
services.push({ name: 'alazab-central-webhook-readiness', port: Number(process.env.CENTRAL_WEBHOOK_PORT || 4010), route: 'ready' });
async function probe({ name, port, route }) {
  const started = Date.now();
  try {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid_port');
    const res = await fetch(`http://127.0.0.1:${port}/${route}`, { signal: AbortSignal.timeout(3500), redirect: 'error' });
    const body = await res.json();
    const semanticOk = body.ok !== false && body.ready !== false && body.alive !== false;
    return { name, port, route, status: res.status, ok: res.ok && semanticOk, elapsed_ms: Date.now() - started };
  } catch {
    return { name, port, route, status: null, ok: false, elapsed_ms: Date.now() - started };
  }
}
Promise.all(services.map(probe)).then(results => {
  const ok = results.every(x => x.ok);
  console.log(JSON.stringify({ checked_at: new Date().toISOString(), ok, results }, null, 2));
  process.exitCode = ok ? 0 : 1;
});
