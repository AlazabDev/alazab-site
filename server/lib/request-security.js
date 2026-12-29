'use strict';
const crypto = require('node:crypto');
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function bearer(value) {
  return typeof value === 'string' ? (/^Bearer +([^\s,]+)$/i.exec(value)?.[1] || '') : '';
}
function verifySha256(raw, signature, secret) {
  if (!Buffer.isBuffer(raw) || !raw.length || !secret || typeof signature !== 'string' ||
      !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  return safeEqual(signature, 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex'));
}
function requireConfiguredKey(getKey, headers = ['x-api-key']) {
  return (req, res, next) => {
    const key = getKey();
    if (!key) return res.status(503).json({ error: 'Access key is not configured' });
    const provided = headers.map(h => req.headers[h]).find(Boolean) || bearer(req.headers.authorization);
    if (!safeEqual(provided, key)) return res.status(401).json({ error: 'Unauthorized' });
    return next();
  };
}
function allowedWebhookUrl(value, list) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    const allowed = new Set(String(list || '').split(',').map(v => v.trim().toLowerCase()).filter(Boolean));
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash &&
      !url.port && allowed.has(url.hostname.toLowerCase());
  } catch { return false; }
}
module.exports = { safeEqual, bearer, verifySha256, requireConfiguredKey, allowedWebhookUrl };
