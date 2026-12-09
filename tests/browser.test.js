import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ActionSchema, executeAction } from '../src/browser/actions.js';
import { attachDetectors, collectFindings } from '../src/browser/detectors.js';
import { GuardError, checkOrigin, createRunGuards, isDestructiveAction } from '../src/browser/guards.js';
import { maskSecret, scanTextForSecrets } from '../src/browser/secret-scan.js';
import { createRoleContext, launchBrowser } from '../src/browser/session.js';
import { captureSnapshot, resolveRef } from '../src/browser/snapshot.js';
import { bindVaultRedaction, createVault } from '../src/browser/vault.js';
import { redact } from '../src/db/redact.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'browser');

// Tiny 1x1 transparent PNG
const ONE_PX_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

// Build synthetic secret tokens dynamically so no static secret patterns sit in test source.
const FAKE_GROQ = ['gsk', 'testleak0000000011xy'].join('_');
const FAKE_SK = ['sk', 'testleak0000000022zw'].join('-');
const FAKE_NV = ['nvapi', 'testleak0000000033mn'].join('-');
const FAKE_VITE = ['sk', 'viteleak00000044qr'].join('-');

let server;
let baseUrl;
let browser;

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    if (reqUrl.pathname === '/app.html' || reqUrl.pathname === '/next.html') {
      const html = await fs.readFile(path.join(FIXTURE_DIR, reqUrl.pathname.slice(1)), 'utf8');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (reqUrl.pathname === '/ok.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(ONE_PX_PNG);
      return;
    }
    if (reqUrl.pathname === '/bundle.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end(`window.__CFG = { groq: "${FAKE_GROQ}", nv: "${FAKE_NV}" };`);
      return;
    }
    if (reqUrl.pathname === '/api/boom') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"boom"}');
      return;
    }
    if (reqUrl.pathname === '/api/reset') {
      req.socket.destroy();
      return;
    }
    if (reqUrl.pathname === '/defects.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Defects Fixture</title></head>
  <body>
    <img src="/missing-Asset.png" alt="missing asset">
    <img src="/ok.png">
    <button></button>
    <a href="/dead-page">Broken Link</a>
    <script>
      const VITE_PUBLIC_API_KEY = "${FAKE_VITE}";
      const inlineKey = "${FAKE_SK}";
      console.error('Fixture console error');
      fetch('/api/boom');
      fetch('/api/reset').catch(() => {});
      setTimeout(() => { throw new Error('Uncaught fixture boom'); }, 10);
    </script>
    <script src="/bundle.js"></script>
  </body>
</html>`);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
  browser = await launchBrowser({ headless: true });
}, 30_000);

afterAll(async () => {
  await browser?.close().catch(() => {});
  await new Promise((resolve) => server?.close(resolve));
}, 30_000);

describe('Browser vault & safety guards', () => {
  it('stores credentials in memory, substitutes placeholders, and binds redaction', () => {
    const vault = createVault();
    vault.set('admin', { username: 'alice@example.com', password: 'SuperSecretPassword99!' });
    const unbind = bindVaultRedaction(vault);

    try {
      expect(vault.substitute('user={{cred.admin.username}}')).toBe('user=alice@example.com');
      expect(() => vault.substitute('{{cred.admin.otp}}')).toThrow(/Missing credential/);
      expect(vault.listValues()).toEqual(['alice@example.com', 'SuperSecretPassword99!']);
      expect(redact('Password is SuperSecretPassword99!')).toBe('Password is [REDACTED]');
    } finally {
      unbind();
      vault.clear();
      expect(vault.listValues()).toEqual([]);
    }
  });

  it('enforces origin allowlist, destructive action detection, rate limit, and page/action caps', async () => {
    expect(checkOrigin('https://app.test/login', 'https://app.test').allowed).toBe(true);
    expect(checkOrigin('https://evil.test/steal', 'https://app.test').allowed).toBe(false);
    expect(isDestructiveAction('Delete Account')).toBe(true);
    expect(isDestructiveAction('Cancel Subscription')).toBe(true);
    expect(isDestructiveAction('View Profile')).toBe(false);

    let clock = 1000;
    const sleeps = [];
    const guards = createRunGuards({
      baseOrigin: 'https://app.test',
      allowDestructive: false,
      actionDelayMs: 300,
      maxPages: 2,
      maxActions: 3,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    guards.recordPageVisit('https://app.test/a');
    guards.recordPageVisit('https://app.test/b');
    expect(() => guards.recordPageVisit('https://app.test/c')).toThrow(GuardError);

    await guards.beforeAction({ url: 'https://app.test/a', targetName: 'Sign in' });
    clock += 100; // 200ms shy of 300ms delay
    await guards.beforeAction({ targetName: 'Continue' });
    expect(sleeps).toEqual([200]);

    await expect(guards.beforeAction({ targetName: 'Delete Account' })).rejects.toMatchObject({
      code: 'DESTRUCTIVE_CONFIRM_REQUIRED',
    });
    await guards.beforeAction({ targetName: 'Delete Account', allowDestructiveOverride: true });
    await expect(guards.beforeAction({ targetName: 'Extra' })).rejects.toMatchObject({
      code: 'MAX_ACTIONS_EXCEEDED',
    });
  });
});

describe('Browser session, snapshot refs, and Action protocol', () => {
  it('captures ARIA refs, resolves locators, executes every action, and converts refs for persistence', async () => {
    const tmpArtifacts = path.join(__dirname, '..', 'data', 'test-artifacts-phase5');
    const vault = createVault();
    vault.set('user', { email: 'qa@example.com', password: 'HiddenPassword123!' });

    const guards = createRunGuards({
      baseOrigin: baseUrl,
      allowDestructive: false,
      actionDelayMs: 0,
      maxPages: 10,
    });

    const roleCtx = await createRoleContext(browser, 'user', {
      allowPrivateTargets: true,
      actionTimeoutMs: 5_000,
    });

    try {
      const page = await roleCtx.newPage();

      // navigate
      await executeAction(page, { action: 'navigate', url: `${baseUrl}/app.html` }, vault, { guards });

      // capture initial snapshot & verify password masking
      const snap1 = await captureSnapshot(page);
      expect(snap1.title).toBe('Fixture App');
      expect(snap1.refs.length).toBeGreaterThan(5);

      const emailRef = snap1.refs.find((r) => r.role === 'textbox' && r.name === 'Email');
      const passRef = snap1.refs.find((r) => r.role === 'textbox' && r.name === 'Password');
      const roleSelectRef = snap1.refs.find((r) => r.role === 'combobox' && r.name === 'Role');
      const checkRef = snap1.refs.find((r) => r.role === 'checkbox' && r.name === 'Remember me');
      const submitRef = snap1.refs.find((r) => r.role === 'button' && r.name === 'Sign in');
      const deleteRef = snap1.refs.find((r) => r.role === 'button' && r.name === 'Delete Account');
      const asyncBtnRef = snap1.refs.find((r) => r.role === 'button' && r.name === 'Load Async');
      const hoverRef = snap1.refs.find((r) => r.role === 'button' && r.name === 'Hover Target');
      const nextLinkRef = snap1.refs.find((r) => r.role === 'link' && r.name === 'Next Page');

      expect(passRef.inputType).toBe('password');
      await expect(resolveRef(page, emailRef.ref)).toBeDefined();

      // fill with vault placeholder -> persistedStep keeps placeholder, never secret
      const fillRes = await executeAction(
        page,
        { action: 'fill', ref: emailRef.ref, value: '{{cred.user.email}}' },
        vault,
        { guards },
      );
      expect(fillRes.persistedStep.target).toEqual({ by: 'role', value: 'textbox', name: 'Email' });
      expect(fillRes.persistedStep.value).toBe('{{cred.user.email}}');

      await executeAction(
        page,
        { action: 'fill', ref: passRef.ref, value: '{{cred.user.password}}' },
        vault,
        { guards },
      );

      // Snapshot diff masks password value
      const snapWithSecret = await captureSnapshot(page, snap1);
      const passAfterFill = snapWithSecret.refs.find((r) => r.name === 'Password');
      expect(passAfterFill.value).toBe('[REDACTED]');
      expect(JSON.stringify(snapWithSecret)).not.toContain('HiddenPassword123!');
      expect(snapWithSecret.diff.changed.length).toBeGreaterThan(0);

      // select, check, click submit
      await executeAction(page, { action: 'select', ref: roleSelectRef.ref, value: 'admin' }, vault, { guards });
      await executeAction(page, { action: 'check', ref: checkRef.ref, checked: true }, vault, { guards });
      await executeAction(page, { action: 'click', ref: submitRef.ref }, vault, { guards });

      await executeAction(
        page,
        {
          action: 'assert',
          kind: 'text',
          target: { by: 'role', value: 'status' },
          expected: 'Signed in as qa@example.com (admin, remember=true, pwdLen=18)',
        },
        vault,
        { guards },
      );

      // destructive action blocked without override
      await expect(
        executeAction(page, { action: 'click', ref: deleteRef.ref }, vault, { guards }),
      ).rejects.toMatchObject({ code: 'DESTRUCTIVE_CONFIRM_REQUIRED' });

      // press, hover, scroll, wait
      await executeAction(page, { action: 'press', key: 'F2', ref: emailRef.ref }, vault, { guards });
      await executeAction(
        page,
        { action: 'assert', kind: 'text', expected: 'Shortcut F2 pressed' },
        vault,
        { guards },
      );
      await executeAction(page, { action: 'hover', ref: hoverRef.ref }, vault, { guards });
      await executeAction(
        page,
        { action: 'assert', kind: 'visible', target: { by: 'text', value: 'Hover revealed' } },
        vault,
        { guards },
      );
      await executeAction(page, { action: 'scroll', direction: 'down', amount: 400 }, vault, { guards });
      await executeAction(page, { action: 'click', ref: asyncBtnRef.ref }, vault, { guards });
      await executeAction(page, { action: 'wait', forText: 'Async ready' }, vault, { guards });

      // assert count, navigate via click, assert url, back, assert not_visible
      await executeAction(
        page,
        { action: 'assert', kind: 'count', target: { by: 'role', value: 'heading' }, count: 1 },
        vault,
        { guards },
      );
      await executeAction(page, { action: 'click', ref: nextLinkRef.ref }, vault, { guards });
      await executeAction(page, { action: 'assert', kind: 'url', expected: '/next.html' }, vault, { guards });
      await executeAction(
        page,
        { action: 'assert', kind: 'visible', target: { by: 'testid', value: 'page-note' } },
        vault,
        { guards },
      );
      await executeAction(page, { action: 'back' }, vault, { guards });
      await executeAction(page, { action: 'assert', kind: 'url', expected: '/app.html' }, vault, { guards });
      await executeAction(
        page,
        { action: 'assert', kind: 'not_visible', target: { by: 'text', value: 'Nonexistent Text' } },
        vault,
        { guards },
      );

      // screenshot & trace helpers
      await roleCtx.startTrace();
      const shot = await roleCtx.captureScreenshot(page, {
        runId: 'phase5-test',
        name: 'login-check',
        artifactsDir: tmpArtifacts,
      });
      const trace = await roleCtx.stopTrace({
        runId: 'phase5-test',
        name: 'login-trace',
        artifactsDir: tmpArtifacts,
      });
      expect(shot.bytes).toBeGreaterThan(0);
      expect(trace.bytes).toBeGreaterThan(0);

      // ActionSchema rejects eval-like or unknown actions
      expect(() => ActionSchema.parse({ action: 'eval', code: 'alert(1)' })).toThrow();
    } finally {
      await roleCtx.close();
      await fs.rm(tmpArtifacts, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe('Passive detectors & secret scanner', () => {
  it('masks secrets with first 4 + last 2 chars and never exposes raw values', () => {
    expect(maskSecret(FAKE_GROQ)).toBe('gsk_***xy');
    const findings = scanTextForSecrets(`const k = "${FAKE_SK}";`, 'app.js');
    expect(findings.length).toBe(1);
    expect(findings[0].severity).toBe('critical');
    expect(JSON.stringify(findings)).not.toContain(FAKE_SK);
    expect(findings[0].title).toContain('sk-t***zw');
  });

  it('detects pageerror, console.error, requestfailed, http_5xx, asset_404, broken_image, dead_link, axe, and secret leaks', async () => {
    const roleCtx = await createRoleContext(browser, 'anonymous', {
      allowPrivateTargets: true,
      actionTimeoutMs: 5_000,
    });

    try {
      const page = await roleCtx.newPage();
      attachDetectors(page, { baseOrigin: baseUrl });
      await page.goto(`${baseUrl}/defects.html`, { waitUntil: 'networkidle' });
      await page.waitForTimeout(80); // allow 10ms setTimeout uncaught error

      const findings = await collectFindings(page);
      const detectors = new Set(findings.map((f) => f.detector));

      expect(detectors.has('pageerror')).toBe(true);
      expect(detectors.has('console_error')).toBe(true);
      expect(detectors.has('request_failed')).toBe(true);
      expect(detectors.has('http_5xx')).toBe(true);
      expect(detectors.has('asset_404')).toBe(true);
      expect(detectors.has('broken_image')).toBe(true);
      expect(detectors.has('dead_link')).toBe(true);
      expect(detectors.has('axe')).toBe(true);
      expect(detectors.has('secret_leak')).toBe(true);

      const asset404 = findings.find((f) => f.detector === 'asset_404');
      expect(asset404.explanation).toMatch(/path casing/i);

      const serialized = JSON.stringify(findings);
      expect(serialized).not.toContain(FAKE_GROQ);
      expect(serialized).not.toContain(FAKE_SK);
      expect(serialized).not.toContain(FAKE_NV);
      expect(serialized).not.toContain(FAKE_VITE);
      expect(serialized).toContain('gsk_***xy');
      expect(serialized).toContain('nvap***mn');
      expect(serialized).toContain('sk-t***zw');
      expect(serialized).toContain('sk-v***qr');
    } finally {
      await roleCtx.close();
    }
  });

  it('reuses crawl-level scannedScriptUrls and checkedLinks caches without redundant fetches', async () => {
    const roleCtx = await createRoleContext(browser, 'anonymous', {
      allowPrivateTargets: true,
      actionTimeoutMs: 5_000,
    });

    try {
      const page = await roleCtx.newPage();
      await page.goto(`${baseUrl}/defects.html`, { waitUntil: 'networkidle' });

      let scriptFetches = 0;
      const scannedScriptUrls = new Set();
      const fetchScript = async (href) => {
        scriptFetches += 1;
        const res = await page.request.get(href, { timeout: 5_000 });
        return res.ok() ? res.text() : null;
      };

      const { scanPageSecrets } = await import('../src/browser/secret-scan.js');
      const firstSecrets = await scanPageSecrets(page, { scannedScriptUrls, fetchScript });
      expect(firstSecrets.length).toBeGreaterThan(0);
      expect(scriptFetches).toBeGreaterThan(0);

      const prevFetches = scriptFetches;
      await scanPageSecrets(page, { scannedScriptUrls, fetchScript });
      expect(scriptFetches).toBe(prevFetches);

      const checkedLinks = new Map();
      const firstFindings = await collectFindings(page, {
        checkedLinks,
        scannedScriptUrls,
        runAxe: false,
      });
      expect(checkedLinks.size).toBeGreaterThan(0);
      expect(firstFindings.some((f) => f.detector === 'dead_link')).toBe(true);
    } finally {
      await roleCtx.close();
    }
  });
});
