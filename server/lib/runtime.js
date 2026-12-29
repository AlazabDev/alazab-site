'use strict';

// Framework-independent primitives, shared by the API and worker services.
function createReadiness(checks, { ttlMs = 2000, timeoutMs = 3000, now = Date.now } = {}) {
  let cached, expires = 0, inFlight;
  // Retain unfinished checks even after an HTTP timeout: probes cannot pile up DB queries.
  const running = new Map();
  async function check(name, fn) {
    if (!running.has(name)) {
      const operation = Promise.resolve().then(fn).then(value => value === true, () => false);
      running.set(name, operation);
      operation.then(() => { if (running.get(name) === operation) running.delete(name); });
    }
    let timer;
    try {
      return await Promise.race([running.get(name), new Promise(resolve => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  }
  return async function readiness() {
    if (cached && now() < expires) return cached;
    if (!inFlight) {
      inFlight = (async () => {
        const entries = await Promise.all(Object.entries(checks).map(async ([name, fn]) => [name, await check(name, fn)]));
        const results = Object.fromEntries(entries);
        cached = Object.freeze({ ok: Object.values(results).every(Boolean), checks: Object.freeze(results) });
        expires = now() + ttlMs;
        return cached;
      })().finally(() => { inFlight = undefined; });
    }
    return inFlight;
  };
}

function makeShutdown(server, { close = async () => {}, timeoutMs = 5000,
  log = console, exit = code => process.exit(code) } = {}) {
  let stopping = false;
  let exitCode = 0;
  let finished = false;
  function finish(code) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    exit(code);
  }
  let timer;
  function shutdown(signal, code = 0) {
    exitCode = Math.max(exitCode, code);
    if (stopping) return;
    stopping = true;
    log.info('[shutdown]', signal);
    timer = setTimeout(() => {
      log.error('[shutdown] drain timeout');
      server.closeAllConnections?.();
      finish(1);
    }, timeoutMs);
    server.close(async error => {
      try { await close(); }
      catch { exitCode = 1; log.error('[shutdown] dependency close failed'); }
      finish(error ? 1 : exitCode);
    });
    server.closeIdleConnections?.();
  }
  return { shutdown, isStopping: () => stopping };
}

function pathOnly(url) {
  return String(url || '/').split(/[?#]/, 1)[0];
}

function publicError(error) {
  const candidate = Number(error.status || error.statusCode || 500);
  const status = Number.isInteger(candidate) && candidate >= 400 && candidate <= 599 ? candidate : 500;
  return { status, message: status >= 500 ? 'Internal server error' : (error.message || 'Request failed') };
}

function stripeWebhookMount(router) {
  return (req, res, next) => {
    if (req.method === 'POST' && /^\/webhook\/?$/i.test(req.path)) return router(req, res, next);
    return next();
  };
}

module.exports = { createReadiness, makeShutdown, pathOnly, publicError, stripeWebhookMount };
