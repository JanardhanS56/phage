import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createPasscodeMiddleware,
  registerAuthRoutes,
  signSessionToken,
  verifySessionToken,
} from '../src/security/passcode.js';
import { resetRateLimiters } from '../src/security/ratelimit.js';

async function startApp(cfg) {
  const app = express();
  app.use(express.json());
  registerAuthRoutes(app, { getCfg: () => cfg });
  app.use(createPasscodeMiddleware({ getCfg: () => cfg }));
  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  app.get('/favicon.ico', (_req, res) => res.type('image/svg+xml').send('<svg/>'));
  app.get('/favicon.svg', (_req, res) => res.type('image/svg+xml').send('<svg/>'));
  app.get('/', (_req, res) => res.send('home'));
  app.get('/api/runs', (_req, res) => res.json({ runs: [] }));

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return {
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
  };
}

describe('security/passcode', () => {
  const servers = [];

  afterEach(async () => {
    resetRateLimiters();
    while (servers.length) {
      const s = servers.pop();
      await new Promise((r) => s.close(r));
    }
  });

  it('signs and verifies session cookies and rejects expired or tampered tokens', () => {
    const token = signSessionToken('judge-code', 'app-secret', { now: 1000, ttlMs: 5000 });
    expect(verifySessionToken(token, 'judge-code', 'app-secret', { now: 2000 })).toBe(true);
    expect(verifySessionToken(token, 'judge-code', 'app-secret', { now: 7000 })).toBe(false);
    expect(verifySessionToken(token, 'other-code', 'app-secret', { now: 2000 })).toBe(false);
    expect(verifySessionToken(`${token}tamper`, 'judge-code', 'app-secret', { now: 2000 })).toBe(false);
  });

  it('allows all requests when ACCESS_PASSCODE is empty', async () => {
    const { server, baseUrl } = await startApp({ accessPasscode: '', appSecret: '' });
    servers.push(server);

    expect((await fetch(`${baseUrl}/`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/runs`)).status).toBe(200);
  });

  it('gates UI and API when ACCESS_PASSCODE is set, while keeping /healthz open', async () => {
    const { server, baseUrl } = await startApp({
      accessPasscode: 'letmein-42',
      appSecret: 'secret-key',
    });
    servers.push(server);

    expect((await fetch(`${baseUrl}/healthz`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/health`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/favicon.ico`, { redirect: 'manual' })).status).toBe(200);
    expect((await fetch(`${baseUrl}/favicon.svg`, { redirect: 'manual' })).status).toBe(200);

    const uiRes = await fetch(`${baseUrl}/`, { redirect: 'manual' });
    expect(uiRes.status).toBe(302);
    expect(uiRes.headers.get('location')).toContain('/login.html');

    const apiBlocked = await fetch(`${baseUrl}/api/runs`);
    expect(apiBlocked.status).toBe(401);

    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: 'wrong' }),
    });
    expect(badLogin.status).toBe(401);

    const okLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: 'letmein-42' }),
    });
    expect(okLogin.status).toBe(200);
    const cookie = okLogin.headers.get('set-cookie').split(';')[0];

    const apiAllowed = await fetch(`${baseUrl}/api/runs`, {
      headers: { Cookie: cookie },
    });
    expect(apiAllowed.status).toBe(200);

    const statusRes = await fetch(`${baseUrl}/api/auth/status`, {
      headers: { Cookie: cookie },
    });
    expect(await statusRes.json()).toEqual({ enabled: true, authenticated: true });

    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST' });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0');
  });
});
