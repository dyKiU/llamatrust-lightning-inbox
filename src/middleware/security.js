const crypto = require('crypto');

function securityHeaders(_req, res, next) {
  res.set({
    'Cache-Control': 'no-store',
    'Strict-Transport-Security': 'max-age=31536000',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'"
  });
  next();
}

// Single-process limiter. Keys are bounded, short-lived hashes, never credentials.
// The reverse proxy must also enforce connection and request limits.
function rateLimit({ limit = 600, windowMs = 60000, maxKeys = 10000 } = {}) {
  const buckets = new Map();
  let nextSweep = 0;
  return (req, res, next) => {
    const now = Date.now();
    if (now >= nextSweep) {
      for (const [key, value] of buckets) if (value.until <= now) buckets.delete(key);
      nextSweep = now + windowMs;
    }
    const identity = `${req.ip || req.socket.remoteAddress}`;
    const keys = [identity];
    if (req.headers.authorization) keys.push(`credential:${req.headers.authorization}`);
    for (const identity of keys) {
      const key = crypto.createHash('sha256').update(identity).digest('hex');
      let bucket = buckets.get(key);
      if (!bucket || bucket.until <= now) {
        if (!bucket && buckets.size >= maxKeys) {
          res.set('Retry-After', String(Math.ceil(windowMs / 1000)));
          return res.status(429).json({ error: 'Too many requests' });
        }
        bucket = { count: 0, until: now + windowMs };
        buckets.set(key, bucket);
      }
      if (++bucket.count > limit) {
        res.set('Retry-After', String(Math.max(1, Math.ceil((bucket.until - now) / 1000))));
        return res.status(429).json({ error: 'Too many requests' });
      }
    }
    next();
  };
}

function errorHandler(err, _req, res, _next) {
  const status = [400, 413, 415].includes(err.status) ? err.status : 500;
  // Never log err/body/URL: parser errors can contain email or credentials.
  if (status === 500) console.error('request_failed');
  res.status(status).json({ error: status === 413 ? 'Payload too large' : status === 500 ? 'Internal server error' : 'Invalid request' });
}

module.exports = { securityHeaders, rateLimit, errorHandler };
