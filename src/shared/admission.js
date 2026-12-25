/**
 * Admission control for the web server: fixed-window rate limits and concurrency caps.
 * Refusals carry `Retry-After` (seconds) and a JSON `retryAfterSeconds`, so clients can back off.
 */

const MAX_TRACKED_KEYS = 10_000;

/**
 * Fixed-window rate limiter. Each key gets `max` requests per `windowMs`.
 * @param {{ windowMs: number, max: number, keyFn: (req: object) => string|null, message?: string, now?: () => number }} options
 * @returns {(req: object, res: object, next: Function) => void}
 */
function createRateLimiter({ windowMs, max, keyFn, message = "Too many requests", now = Date.now }) {
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const windows = new Map();

  function prune(t) {
    if (windows.size <= MAX_TRACKED_KEYS) return;
    for (const [key, entry] of windows) {
      if (entry.resetAt <= t) windows.delete(key);
    }
  }

  return function rateLimit(req, res, next) {
    const key = keyFn(req);
    if (key == null) return next();
    const t = now();
    prune(t);
    let entry = windows.get(key);
    if (!entry || entry.resetAt <= t) {
      entry = { count: 0, resetAt: t + windowMs };
      windows.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - t) / 1000));
      res.setHeader("Retry-After", String(retryAfterSeconds));
      return res.status(429).json({ error: message, retryAfterSeconds });
    }
    return next();
  };
}

/**
 * Concurrency limiter with a global cap and a per-key cap.
 * `tryAcquire(key)` returns a release function, or null when a cap is reached.
 * @param {{ maxTotal: number, maxPerKey: number }} limits
 */
function createConcurrencyLimiter({ maxTotal, maxPerKey }) {
  const perKey = new Map();
  let total = 0;

  return {
    tryAcquire(key) {
      const current = perKey.get(key) || 0;
      if (total >= maxTotal) return { reason: "total", release: null };
      if (current >= maxPerKey) return { reason: "key", release: null };
      total += 1;
      perKey.set(key, current + 1);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        total -= 1;
        const left = (perKey.get(key) || 1) - 1;
        if (left <= 0) perKey.delete(key);
        else perKey.set(key, left);
      };
      return { reason: null, release };
    },
    activeTotal() {
      return total;
    },
    activeFor(key) {
      return perKey.get(key) || 0;
    },
  };
}

module.exports = {
  createRateLimiter,
  createConcurrencyLimiter,
};
