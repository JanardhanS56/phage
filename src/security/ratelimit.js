import { getConfig } from '../config.js';

const ONE_HOUR_MS = 60 * 60 * 1000;
const FIFTEEN_MIN_MS = 15 * 60 * 1000;

export function getClientIp(req) {
  const raw = req.ip || req.socket?.remoteAddress || 'unknown';
  return String(raw).replace(/^::ffff:/, '');
}

/**
 * Create an in-memory per-IP fixed-window rate limiter.
 * @param {{
 *   max?: () => number,
 *   windowMs?: number,
 *   now?: () => number,
 *   keyFn?: (req: import('express').Request) => string
 * }} [options]
 */
export function createRateLimiter({
  max = () => getConfig().rateLimitRunsPerHour,
  windowMs = ONE_HOUR_MS,
  now = () => Date.now(),
  keyFn = getClientIp,
} = {}) {
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const buckets = new Map();

  function pruneExpired(currentNow) {
    if (buckets.size < 1000) return;
    for (const [k, entry] of buckets) {
      if (entry.resetAt <= currentNow) buckets.delete(k);
    }
  }

  function middleware(req, res, next) {
    const limit = typeof max === 'function' ? max() : max;
    const currentNow = now();
    pruneExpired(currentNow);

    const key = keyFn(req);
    let entry = buckets.get(key);
    if (!entry || entry.resetAt <= currentNow) {
      entry = { count: 0, resetAt: currentNow + windowMs };
      buckets.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, limit - entry.count);
    const resetSec = Math.max(1, Math.ceil((entry.resetAt - currentNow) / 1000));

    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));

    if (entry.count > limit) {
      res.setHeader('Retry-After', String(resetSec));
      return res.status(429).json({
        error: 'Rate limit exceeded. Try again later.',
        retryAfterSec: resetSec,
      });
    }

    return next();
  }

  function reset() {
    buckets.clear();
  }

  return { middleware, reset };
}

const defaultRunLimiter = createRateLimiter({
  max: () => getConfig().rateLimitRunsPerHour,
  windowMs: ONE_HOUR_MS,
});

const defaultAuthLimiter = createRateLimiter({
  max: () => 20,
  windowMs: FIFTEEN_MIN_MS,
});

export function rateLimitRuns(req, res, next) {
  return defaultRunLimiter.middleware(req, res, next);
}

export function rateLimitAuth(req, res, next) {
  return defaultAuthLimiter.middleware(req, res, next);
}

export function resetRateLimiters() {
  defaultRunLimiter.reset();
  defaultAuthLimiter.reset();
}
