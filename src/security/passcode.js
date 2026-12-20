import crypto from 'node:crypto';
import { getConfig } from '../config.js';
import { rateLimitAuth } from './ratelimit.js';

const COOKIE_NAME = 'phage_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const PUBLIC_PATHS = new Set([
  '/healthz',
  '/api/health',
  '/favicon.ico',
  '/favicon.svg',
  '/login.html',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/status',
  '/styles/tokens.css',
  '/styles/app.css',
  '/js/common.js',
  '/js/login.js',
]);

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

export function timingSafeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

export function parseCookies(headerValue) {
  const out = {};
  if (!headerValue) return out;
  for (const part of String(headerValue).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function deriveSigningKey(accessPasscode, appSecret) {
  return crypto
    .createHash('sha256')
    .update(`phage-session:${appSecret || ''}:${accessPasscode}`)
    .digest();
}

export function signSessionToken(
  accessPasscode,
  appSecret = '',
  { now = Date.now(), ttlMs = SESSION_TTL_MS } = {},
) {
  const exp = now + ttlMs;
  const payload = `v1.${exp}`;
  const sig = crypto
    .createHmac('sha256', deriveSigningKey(accessPasscode, appSecret))
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySessionToken(
  token,
  accessPasscode,
  appSecret = '',
  { now = Date.now() } = {},
) {
  if (!token || !accessPasscode) return false;
  const parts = String(token).split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;

  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp <= now) return false;

  const payload = `${parts[0]}.${parts[1]}`;
  const expectedSig = crypto
    .createHmac('sha256', deriveSigningKey(accessPasscode, appSecret))
    .update(payload)
    .digest('base64url');

  return timingSafeEqualText(parts[2], expectedSig);
}

function isRequestAuthenticated(req, cfg) {
  if (!cfg.accessPasscode) return true;

  const headerPass = req.headers?.['x-phage-passcode'];
  if (typeof headerPass === 'string' && timingSafeEqualText(headerPass, cfg.accessPasscode)) {
    return true;
  }

  const authHeader = req.headers?.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (timingSafeEqualText(token, cfg.accessPasscode)) return true;
  }

  const cookies = parseCookies(req.headers?.cookie);
  const sessionCookie = cookies[COOKIE_NAME];
  return verifySessionToken(sessionCookie, cfg.accessPasscode, cfg.appSecret);
}

function formatSessionCookie(value, req, maxAgeSec) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  const forwardedProto = String(req.headers?.['x-forwarded-proto'] || '').toLowerCase();
  if (req.secure || forwardedProto === 'https') {
    parts.push('Secure');
  }
  return parts.join('; ');
}

/**
 * Create Express middleware enforcing ACCESS_PASSCODE when configured.
 * @param {{ getCfg?: () => { accessPasscode: string, appSecret: string } }} [options]
 */
export function createPasscodeMiddleware({ getCfg = getConfig } = {}) {
  return function passcodeMiddleware(req, res, next) {
    const cfg = getCfg();
    if (!cfg.accessPasscode) return next();
    if (PUBLIC_PATHS.has(req.path)) return next();
    if (isRequestAuthenticated(req, cfg)) return next();

    if (req.path.startsWith('/api/')) {
      return res.status(401).json({ error: 'Passcode required' });
    }

    const rawNext = req.originalUrl && req.originalUrl.startsWith('/') ? req.originalUrl : '/';
    const safeNext = rawNext.startsWith('/login.html') ? '/' : rawNext;
    return res.redirect(302, `/login.html?next=${encodeURIComponent(safeNext)}`);
  };
}

export function requirePasscode(req, res, next) {
  return createPasscodeMiddleware()(req, res, next);
}

/**
 * Register passcode authentication endpoints (/api/auth/login, /logout, /status).
 * @param {import('express').Express} app
 * @param {{ getCfg?: () => { accessPasscode: string, appSecret: string } }} [options]
 */
export function registerAuthRoutes(app, { getCfg = getConfig } = {}) {
  app.get('/api/auth/status', (req, res) => {
    const cfg = getCfg();
    res.status(200).json({
      enabled: Boolean(cfg.accessPasscode),
      authenticated: isRequestAuthenticated(req, cfg),
    });
  });

  app.post('/api/auth/login', rateLimitAuth, (req, res) => {
    const cfg = getCfg();
    if (!cfg.accessPasscode) {
      return res.status(200).json({ ok: true, enabled: false });
    }

    const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode : '';
    if (!timingSafeEqualText(passcode, cfg.accessPasscode)) {
      return res.status(401).json({ error: 'Invalid passcode' });
    }

    const token = signSessionToken(cfg.accessPasscode, cfg.appSecret);
    res.setHeader(
      'Set-Cookie',
      formatSessionCookie(token, req, Math.floor(SESSION_TTL_MS / 1000)),
    );
    return res.status(200).json({ ok: true });
  });

  app.post('/api/auth/logout', (req, res) => {
    res.setHeader('Set-Cookie', formatSessionCookie('', req, 0));
    return res.status(200).json({ ok: true });
  });
}
