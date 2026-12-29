'use strict';
const crypto = require('node:crypto');
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const hash = token => crypto.createHash('sha256').update(token).digest('hex');
function authorized(header, expectedHash) {
  const match = /^Bearer ([A-Za-z0-9_-]{32,160})$/.exec(String(header || ''));
  if (!match || !/^[a-f0-9]{64}$/.test(expectedHash || '')) return false;
  return crypto.timingSafeEqual(Buffer.from(hash(match[1]), 'hex'), Buffer.from(expectedHash, 'hex'));
}
function validateConfig(config) {
  if (!config || !/^[a-f0-9]{64}$/.test(config.admin_token_hash || '') || !Array.isArray(config.hosts) || !config.hosts.length || config.hosts.length > 100) throw new Error('Invalid collector configuration');
  const ids = new Set();
  for (const h of config.hosts) {
    if (!ID.test(h.id) || !ID.test(h.hostname) || !/^[a-f0-9]{64}$/.test(h.token_hash || '') || ids.has(h.id) || h.token_hash === config.admin_token_hash) throw new Error('Invalid host registration');
    ids.add(h.id);
  }
  if (new Set(config.hosts.map(x=>x.token_hash)).size !== config.hosts.length) throw new Error('Host keys must be unique');
  return config;
}
function validateSample(s, host, time = Date.now()) {
  if (!s || s.schema !== 1 || s.host_id !== host.id || s.hostname !== host.hostname ||
      typeof s.sampled_at !== 'string') throw new Error('Invalid host identity');
  const timestamp = Date.parse(s.sampled_at);
  if (!Number.isFinite(timestamp) || Math.abs(time-timestamp) > 120000) throw new Error('Sample timestamp outside allowed window');
  const number = (x,min,max) => typeof x === 'number' && Number.isFinite(x) && x>=min && x<=max;
  const m=s.metrics;
  if (!m || !number(m.cpu_count,1,4096) || !Number.isInteger(m.cpu_count) ||
      !number(m.memory_total_bytes,1,1e16) || !number(m.memory_available_bytes,0,m.memory_total_bytes) ||
      !number(m.disk_total_bytes,1,1e17) || !number(m.disk_available_bytes,0,m.disk_total_bytes) ||
      !number(m.load_1m,0,1e6) || !number(m.uptime_seconds,0,1e12) || typeof m.reboot_required !== 'boolean') throw new Error('Invalid metrics');
  if (!Array.isArray(s.services) || s.services.length>50) throw new Error('Invalid services');
  const names=new Set();
  const services=s.services.map(x=>{
    if (!x || !ID.test(x.name) || names.has(x.name) || typeof x.ok !== 'boolean' ||
      !(x.status===null || (Number.isInteger(x.status)&&x.status>=100&&x.status<=599)) ||
      !number(x.elapsed_ms,0,30000)) throw new Error('Invalid service result');
    names.add(x.name);
    return {name:x.name,ok:x.ok,status:x.status,elapsed_ms:x.elapsed_ms};
  });
  // Rebuild fields, never persist unvalidated payload data or credentials.
  return {schema:1,host_id:host.id,hostname:host.hostname,sampled_at:new Date(timestamp).toISOString(),
    metrics:{cpu_count:m.cpu_count,memory_total_bytes:m.memory_total_bytes,memory_available_bytes:m.memory_available_bytes,disk_total_bytes:m.disk_total_bytes,disk_available_bytes:m.disk_available_bytes,load_1m:m.load_1m,uptime_seconds:m.uptime_seconds,reboot_required:m.reboot_required},services};
}
module.exports={ID,hash,authorized,validateConfig,validateSample};
