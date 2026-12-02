import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('/az is decoupled from Vite build output', () => {
  const viteConfig = read('vite.config.ts');
  assert.match(viteConfig, /copyPublicDir:\s*false/);
  assert.match(viteConfig, /BUILD_EXCLUDED_PUBLIC_ENTRIES\s*=\s*new Set\(\["az"/);
  assert.equal(existsSync(new URL('../public/az/manifest.json', import.meta.url)), true);
});

test('Nginx configs serve /az directly from public/az without regex hijack', () => {
  for (const cfgPath of ['config/alazab.com', 'server/config/alazab.com']) {
    const cfg = read(cfgPath);
    assert.match(cfg, /location\s+\^~\s+\/az\//, `${cfgPath} must use ^~ /az/`);
    assert.match(cfg, /alias\s+\/var\/www\/core\/alazab-site\/public\/az\//, `${cfgPath} must alias public/az`);
  }
});

test('Backend API and MCP expose decoupled /az access routes and tools', () => {
  const serverIndex = read('server/index.js');
  assert.match(serverIndex, /require\('\.\/routes\/az'\)/);
  assert.match(serverIndex, /app\.use\('\/api\/az',\s*azRoutes\)/);

  const mcpServer = read('server/mcp/server.js');
  assert.match(mcpServer, /'az\.context'/);
  assert.match(mcpServer, /'az\.list'/);
  assert.match(mcpServer, /'az\.read'/);
  assert.match(mcpServer, /'az\.search'/);
});
