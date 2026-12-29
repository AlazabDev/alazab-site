'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createReadiness, makeShutdown, pathOnly, publicError } = require('../lib/runtime');

test('readiness coalesces concurrent requests and caches successful checks', async () => {
  let calls = 0, clock = 1;
  const ready = createReadiness({ db: async () => { calls++; return true; } }, { now: () => clock, ttlMs: 100 });
  const results = await Promise.all(Array.from({ length: 50 }, () => ready()));
  assert.equal(calls, 1);
  assert.deepEqual(results[0], { ok: true, checks: { db: true } });
  await ready();
  assert.equal(calls, 1);
  clock += 101;
  await ready();
  assert.equal(calls, 2);
});
test('failures become not-ready without throwing', async () => {
  const ready = createReadiness({ db: async () => { throw new Error('private'); }, mcp: async () => false });
  assert.deepEqual(await ready(), { ok: false, checks: { db: false, mcp: false } });
});
test('timeouts are bounded and never multiply an unresolved DB probe', async () => {
  let calls = 0, resolve;
  const ready = createReadiness({ db: () => { calls++; return new Promise(r => { resolve = r; }); } }, { timeoutMs: 15, ttlMs: 0 });
  assert.equal((await ready()).ok, false);
  assert.equal((await ready()).ok, false);
  assert.equal(calls, 1);
  resolve(true);
  await new Promise(r => setImmediate(r));
  assert.equal((await ready()).ok, false);
  assert.equal(calls, 2);
  resolve(true);
});
test('graceful shutdown closes once and upgrades a fatal signal to failure', async () => {
  let closed = 0, pool = 0, callback;
  const result = new Promise(resolve => {
    const server = { close(fn) { closed++; callback = fn; }, closeIdleConnections() {} };
    const controller = makeShutdown(server, { close: async () => { pool++; }, exit: resolve, log: { info() {}, error() {} } });
    controller.shutdown('SIGTERM');
    controller.shutdown('uncaughtException', 1);
    assert.equal(controller.isStopping(), true);
    callback();
  });
  assert.equal(await result, 1);
  assert.equal(closed, 1);
  assert.equal(pool, 1);
});
test('shutdown deadline closes persistent connections and fails', async () => {
  let forced = 0;
  const result = new Promise(resolve => {
    const controller = makeShutdown({ close() {}, closeAllConnections() { forced++; } }, { timeoutMs: 15, exit: resolve, log: { info() {}, error() {} } });
    controller.shutdown('SIGTERM');
  });
  assert.equal(await result, 1);
  assert.equal(forced, 1);
});
test('sensitive query values are removed and server errors are generic', () => {
  assert.equal(pathOnly('/api/webhook?hub.verify_token=private'), '/api/webhook');
  assert.deepEqual(publicError({ status: 500, message: 'private' }), { status: 500, message: 'Internal server error' });
  assert.deepEqual(publicError({ status: 400, message: 'Invalid request' }), { status: 400, message: 'Invalid request' });
  assert.equal(publicError({ status: 200 }).status, 500);
});
test('early Stripe router only matches POST webhook, not other routes', () => {
  const { stripeWebhookMount } = require('../lib/runtime');
  let routed = 0, passed = 0;
  const handle = stripeWebhookMount(() => routed++);
  const next = () => passed++;
  handle({ method: 'POST', path: '/webhook' }, {}, next);
  handle({ method: 'POST', path: '/WEBHOOK/' }, {}, next);
  handle({ method: 'POST', path: '/other' }, {}, next);
  handle({ method: 'GET', path: '/webhook' }, {}, next);
  assert.equal(routed, 2);
  assert.equal(passed, 2);
});
