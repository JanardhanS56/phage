import { describe, expect, it, vi } from 'vitest';
import { createRateLimiter } from '../src/security/ratelimit.js';

function mockRes() {
  const headers = {};
  return {
    headers,
    statusCode: 200,
    body: null,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

describe('security/ratelimit', () => {
  it('allows up to max requests per IP and blocks subsequent ones with 429 + Retry-After', () => {
    let time = 1_000_000;
    const limiter = createRateLimiter({
      max: () => 2,
      windowMs: 60_000,
      now: () => time,
    });

    const next = vi.fn();
    const reqA = { ip: '203.0.113.10' };
    const reqB = { ip: '203.0.113.11' };

    const r1 = mockRes();
    limiter.middleware(reqA, r1, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(r1.headers['x-ratelimit-remaining']).toBe('1');

    const r2 = mockRes();
    limiter.middleware(reqA, r2, next);
    expect(next).toHaveBeenCalledTimes(2);
    expect(r2.headers['x-ratelimit-remaining']).toBe('0');

    const r3 = mockRes();
    limiter.middleware(reqA, r3, next);
    expect(next).toHaveBeenCalledTimes(2);
    expect(r3.statusCode).toBe(429);
    expect(r3.headers['retry-after']).toBe('60');
    expect(r3.body.error).toMatch(/Rate limit exceeded/);

    // Different IP still allowed
    const rB = mockRes();
    limiter.middleware(reqB, rB, next);
    expect(next).toHaveBeenCalledTimes(3);

    // Window expiry resets quota
    time += 60_001;
    const r4 = mockRes();
    limiter.middleware(reqA, r4, next);
    expect(next).toHaveBeenCalledTimes(4);
  });
});
