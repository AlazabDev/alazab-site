'use strict';
// Run with installed dependencies. Uses a local dummy Stripe router, no payments or external calls.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { stripeWebhookMount } = require('../lib/runtime');
test('only Stripe webhook reaches the early raw body router; other Stripe routes receive parsed JSON', async () => {
  const app = express();
  const router = express.Router();
  router.post('/webhook', express.raw({ type: 'application/json' }), (req, res) => res.json({ raw: Buffer.isBuffer(req.body), body: req.body.toString() }));
  router.post('/other', (req, res) => res.json({ body: req.body }));
  app.use('/api/stripe', stripeWebhookMount(router));
  app.use(express.json());
  app.use('/api/stripe', router);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/stripe`;
    const body = '{ "test": true }';
    const call = async target => (await fetch(url + target, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })).json();
    assert.deepEqual(await call('/webhook'), { raw: true, body });
    assert.deepEqual(await call('/other'), { body: { test: true } });
  } finally { await new Promise(resolve => server.close(resolve)); }
});
