// Shared admin authentication middleware.
// Contract matches routes/admin.js and routes/dynamic-routes.js:
// callers must supply ADMIN_API_KEY via the x-admin-key header or a Bearer token.
'use strict';

const crypto = require('node:crypto');

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function requireAdminKey(req, res, next) {
  const adminKey = process.env.ADMIN_API_KEY;
  if (!adminKey) {
    return res.status(503).json({ error: 'Admin API not configured. Set ADMIN_API_KEY in .env' });
  }
  const provided =
    req.headers['x-admin-key'] ||
    (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
  if (!provided || !safeEqual(String(provided), String(adminKey))) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

module.exports = requireAdminKey;
module.exports.requireAdminKey = requireAdminKey;
module.exports.safeEqual = safeEqual;
