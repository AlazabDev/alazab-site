/**
 * routes/az.js — Direct team & AI-agent access to public/az
 * =========================================================
 * Serves structured read-only access to /var/www/core/alazab-site/public/az
 * completely independent of frontend Vite builds.
 *
 * Reuses the hardened filesystem store from server/mcp/knowledge/tools.js
 * (no traversal, no symlinks, no dotfiles, UTF-8 safe bounded pagination).
 */

'use strict';

const express = require('express');
const path = require('node:path');
const { createStore } = require('../mcp/knowledge/tools');

const router = express.Router();

const AZ_ROOT = process.env.AZ_KNOWLEDGE_ROOT || path.resolve(__dirname, '../../public/az');
let storeInstance = null;

function getStore() {
  if (!storeInstance) {
    storeInstance = createStore(AZ_ROOT, { writable: false });
  }
  return storeInstance;
}

function parseOptionalInt(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : NaN;
}

function sendStoreError(res, err) {
  if (err && err.code === 'ENOENT') {
    return res.status(404).json({ ok: false, error: 'Path not found in /az' });
  }
  const msg = err?.message || 'Unable to access /az resource';
  const isClientError =
    /Invalid|denied|outside|required|Not a regular|UTF-8|Query|Search scope|Symbolic/i.test(msg);
  return res.status(isClientError ? 400 : 500).json({ ok: false, error: isClientError ? msg : 'Unable to access /az resource' });
}

// Ensure fresh responses so live edits in public/az are immediately visible
router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  next();
});

// GET /api/az — Service overview & manifest
router.get('/', async (req, res) => {
  try {
    const ctx = await getStore().context();
    let manifest = null;
    try {
      manifest = JSON.parse(ctx.manifest.text);
    } catch {
      manifest = { raw: ctx.manifest.text };
    }
    res.json({
      ok: true,
      portal: 'alazab-az',
      decoupled_from_build: true,
      public_url: 'https://alazab.com/az/',
      manifest_url: 'https://alazab.com/az/manifest.json',
      session_state: ctx.session_state,
      endpoints: {
        manifest: '/api/az/manifest',
        context: '/api/az/context',
        list: '/api/az/list?path=&offset=0&limit=100',
        read: '/api/az/read?path=manifest.json&offset=0&limit=65536',
        search: '/api/az/search?q=&path=&limit=20',
      },
      manifest,
    });
  } catch (err) {
    return sendStoreError(res, err);
  }
});

// GET /api/az/manifest — Parsed manifest.json
router.get('/manifest', async (req, res) => {
  try {
    const file = await getStore().read({ relative_path: 'manifest.json' });
    res.type('application/json').send(file.text);
  } catch (err) {
    return sendStoreError(res, err);
  }
});

// GET /api/az/context — Manifest + latest handover session
router.get('/context', async (req, res) => {
  try {
    const ctx = await getStore().context();
    res.json({ ok: true, ...ctx });
  } catch (err) {
    return sendStoreError(res, err);
  }
});

// GET /api/az/list — Paginated directory listing
router.get('/list', async (req, res) => {
  try {
    const relative_path = String(req.query.path || '');
    const offset = parseOptionalInt(req.query.offset);
    const limit = parseOptionalInt(req.query.limit);
    const result = await getStore().list({ relative_path, offset, limit });
    res.json({ ok: true, ...result });
  } catch (err) {
    return sendStoreError(res, err);
  }
});

// GET /api/az/read — Paginated UTF-8 text file reader
router.get('/read', async (req, res) => {
  try {
    const relative_path = String(req.query.path || '');
    const offset = parseOptionalInt(req.query.offset);
    const limit = parseOptionalInt(req.query.limit);
    const result = await getStore().read({ relative_path, offset, limit });
    res.json({ ok: true, ...result });
  } catch (err) {
    return sendStoreError(res, err);
  }
});

// GET /api/az/search — Filename & text search
router.get('/search', async (req, res) => {
  try {
    const query = String(req.query.q || req.query.query || '');
    const relative_path = String(req.query.path || '');
    const limit = parseOptionalInt(req.query.limit);
    const result = await getStore().search({ query, relative_path, limit });
    res.json({ ok: true, ...result });
  } catch (err) {
    return sendStoreError(res, err);
  }
});

module.exports = router;
