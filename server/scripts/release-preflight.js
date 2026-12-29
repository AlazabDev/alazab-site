'use strict';
// Read-only gate: no npm install, no PM2 commands, no schema migration, no network.
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const lock = require('../package-lock.json');
const { apps } = require('../ecosystem.config');
const failures = [];
function check(ok, name) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures.push(name);
}
check(process.versions.node === pkg.engines.node, `Node version: actual ${process.versions.node}; declared ${pkg.engines.node}`);
const entrypoints = apps.map(app => ({ name: app.name, entry: path.resolve(app.cwd || root, app.script) }));
for (const {name, entry} of entrypoints) check(fs.existsSync(entry), `${name}: ${path.relative(root, entry)}`);
const rootLock = lock.packages?.[''] || {};
for (const group of ['dependencies', 'devDependencies']) {
  const expected = pkg[group] || {};
  const actual = rootLock[group] || {};
  const mismatches = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].filter(name => expected[name] !== actual[name]);
  check(!mismatches.length, `lockfile ${group}${mismatches.length ? ': ' + mismatches.join(', ') : ''}`);
}
const missing = Object.keys(pkg.dependencies).filter(name => {
  try { require.resolve(name, { paths: [root] }); return false; } catch { return true; }
});
check(!missing.length, `runtime modules resolvable (${Object.keys(pkg.dependencies).length - missing.length}/${Object.keys(pkg.dependencies).length})`);
console.log(JSON.stringify({ ok: failures.length === 0, failure_count: failures.length, failures }, null, 2));
process.exitCode = failures.length ? 1 : 0;
