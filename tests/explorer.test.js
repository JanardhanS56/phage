import http from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRoleContext, launchBrowser } from '../src/browser/session.js';
import { createVault } from '../src/browser/vault.js';
import { authenticateRole } from '../src/explorer/auth.js';
import { crawlSite } from '../src/explorer/crawl.js';
import { detectLoginWall } from '../src/explorer/login-detect.js';
import { buildSiteMap } from '../src/explorer/sitemap.js';
import { resetBudget } from '../src/llm/budget.js';
import { resetMemoryCache } from '../src/llm/cache.js';
import { createKeyPool } from '../src/llm/keypool.js';
import { resetCircuitBreakers } from '../src/llm/router.js';
import { createLogger } from '../src/logger.js';
import { askUser, resetAskState, submitUserAnswer } from '../src/orchestrator/ask.js';
import { resetEventState, subscribe } from '../src/orchestrator/events.js';

const TEST_PASS = ['Secret', 'TestPass', '77!'].join('');
const RUN_ID = '77777777-7777-4777-8777-777777777777';

function createExplorerDb() {
  const run = { id: RUN_ID, url: '', status: 'running', config: {} };
  const sitePages = [];
  const findings = [];
  const events = [];
  const llmCalls = [];

  return {
    run,
    sitePages,
    findings,
    events,
    llmCalls,
    query: vi.fn(async (sql, params = []) => {
      if (sql.includes('FROM runs WHERE id')) {
        return { rows: [{ ...run }] };
      }
      if (sql.startsWith('UPDATE runs SET')) {
        const m = sql.match(/status = \$(\d+)/);
        if (m) run.status = params[Number(m[1]) - 1];
        return { rows: [{ ...run }] };
      }
      if (sql.includes('INSERT INTO site_pages')) {
        const row = {
          run_id: params[0],
          url: params[1],
          title: params[2],
          depth: params[3],
          requires_auth: params[4],
          aria_snapshot: params[5],
          forms: JSON.parse(params[6]),
        };
        sitePages.push(row);
        return { rows: [row] };
      }
      if (sql.includes('INSERT INTO findings')) {
        const row = {
          run_id: params[0],
          kind: params[2],
          detector: params[3],
          severity: params[4],
          title: params[5],
          explanation: params[6],
          page_url: params[8],
        };
        findings.push(row);
        return { rows: [row] };
      }
      if (sql.includes('INSERT INTO llm_calls')) {
        const row = {
          run_id: params[0],
          role: params[1],
          tier: params[2],
          provider: params[3],
          model: params[4],
          key_alias: params[5],
          request: params[14] ? JSON.parse(params[14]) : null,
          response: params[15] ? JSON.parse(params[15]) : null,
        };
        llmCalls.push(row);
        return { rows: [row] };
      }
      if (sql.includes('MAX(seq)')) {
        return { rows: [{ max_seq: events.length }] };
      }
      if (sql.includes('INSERT INTO agent_events')) {
        const row = {
          id: events.length + 1,
          run_id: params[0],
          seq: params[1],
          ts: new Date().toISOString(),
          type: params[2],
          role: params[3],
          payload: JSON.parse(params[4]),
        };
        events.push(row);
        return { rows: [row] };
      }
      return { rows: [] };
    }),
  };
}

let server;
let baseUrl;
let browser;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    const cookie = req.headers.cookie || '';
    const isAuthed = cookie.includes('session=valid-auth-cookie');

    if (reqUrl.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Home Portal</title></head>
  <body>
    <h1>Welcome Home</h1>
    <nav>
      <a href="/about">About</a>
      <a href="/admin">Admin Area</a>
      <a href="https://external.example.test/leave">External</a>
    </nav>
    <button type="button" id="spa-tab">Users View</button>
    <form id="contact-form">
      <label>Message <input type="text" name="msg" required></label>
      <button type="submit">Send</button>
    </form>
    <img src="/missing-logo.png" alt="Logo">
    <script>
      console.error('Home passive console error');
      document.getElementById('spa-tab').addEventListener('click', () => {
        history.pushState({}, '', '/spa-users');
      });
    </script>
  </body>
</html>`);
      return;
    }

    if (reqUrl.pathname === '/about') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html lang="en"><head><title>About</title></head><body><h1>About Us</h1></body></html>');
      return;
    }

    if (reqUrl.pathname === '/spa-users') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html lang="en"><head><title>SPA Users</title></head><body><h1>SPA Users Directory</h1></body></html>');
      return;
    }

    if (reqUrl.pathname === '/login' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Sign In</title></head>
  <body>
    <h1>Sign In</h1>
    <form method="POST" action="/login">
      <label>Username <input type="text" name="username" required></label>
      <label>Password <input type="password" name="password" required></label>
      <button type="submit">Sign in</button>
    </form>
    <a href="/signup">Create account</a>
    <a href="/forgot">Forgot password</a>
  </body>
</html>`);
      return;
    }

    if (reqUrl.pathname === '/login' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        if (body.get('username') === 'qa-owner' && body.get('password') === TEST_PASS) {
          res.writeHead(302, {
            'Set-Cookie': 'session=valid-auth-cookie; HttpOnly; Path=/',
            Location: '/admin',
          });
          res.end();
          return;
        }
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html lang="en"><head><title>Sign In Failed</title></head>
<body>
  <p role="alert">Invalid username or password</p>
  <form method="POST" action="/login">
    <label>Username <input type="text" name="username"></label>
    <label>Password <input type="password" name="password"></label>
    <button type="submit">Sign in</button>
  </form>
</body></html>`);
      });
      return;
    }

    if (reqUrl.pathname === '/admin') {
      if (!isAuthed) {
        res.writeHead(302, { Location: '/login' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Admin Dashboard</title></head>
  <body>
    <h1>Admin Dashboard</h1>
    <p>Welcome qa-owner</p>
    <a href="/admin/reports">Protected Reports</a>
    <button type="button">Log out</button>
  </body>
</html>`);
      return;
    }

    if (reqUrl.pathname === '/admin/reports') {
      if (!isAuthed) {
        res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html lang="en"><head><title>Forbidden</title></head><body><h1>403 Forbidden</h1></body></html>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Admin Reports</title></head>
  <body>
    <h1>Protected Reports</h1>
    <form id="filter-form">
      <label>Quarter <input type="text" name="q"></label>
      <button type="submit">Filter</button>
    </form>
  </body>
</html>`);
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not Found');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await launchBrowser({ headless: true });
}, 30_000);

afterAll(async () => {
  await browser?.close().catch(() => {});
  await new Promise((r) => server?.close(r));
}, 30_000);

afterEach(() => {
  resetAskState();
  resetEventState();
  resetBudget();
  resetMemoryCache();
  resetCircuitBreakers();
});

function createLoginOperatorLlmOptions() {
  const keyPool = createKeyPool({
    keysByProvider: { groq: ['gsk_explorer_test_key'] },
    rpmByProvider: { groq: 30 },
  });
  const llmConfig = {
    providers: { groq: { baseUrl: 'https://groq.test/v1', keysEnv: 'GROQ_API_KEYS', rpmPerKey: 30 } },
    tiers: { fast: [{ provider: 'groq', model: 'mock-fast' }], smart: [{ provider: 'groq', model: 'mock-smart' }] },
    roles: { operator: 'fast', explorer: 'fast' },
    escalation: { operatorToSmartAfterFailures: 2, invalidJsonEscalatesTier: true },
    temperature: { operator: 0, explorer: 0 },
  };
  const clientFactory = () => ({
    chat: {
      completions: {
        async create({ messages }) {
          const userMsg = JSON.parse(messages[messages.length - 1].content);
          const refs = userMsg.observation.refs || [];
          const userRef = refs.find((r) => r.role === 'textbox' && /username/i.test(r.name));
          const passRef = refs.find((r) => r.role === 'textbox' && /password/i.test(r.name));
          const submitRef = refs.find((r) => r.role === 'button' && /sign in/i.test(r.name));
          const doneSteps = (userMsg.history || []).filter((h) => h.ok);

          let turn;
          if (doneSteps.length === 0 && userRef) {
            turn = {
              intent: 'Fill username placeholder',
              action: { action: 'fill', ref: userRef.ref, value: '{{cred.user.username}}' },
            };
          } else if (doneSteps.length === 1 && passRef) {
            turn = {
              intent: 'Fill password placeholder',
              action: { action: 'fill', ref: passRef.ref, value: '{{cred.user.password}}' },
            };
          } else if (doneSteps.length === 2 && submitRef) {
            turn = {
              intent: 'Submit login form',
              action: { action: 'click', ref: submitRef.ref },
            };
          } else {
            turn = {
              intent: 'Verify login completed',
              action: { action: 'finish', status: 'pass', summary: 'Logged in' },
            };
          }
          return {
            choices: [{ message: { content: JSON.stringify(turn) } }],
            usage: { prompt_tokens: 20, completion_tokens: 15 },
          };
        },
      },
    },
  });

  return { llmConfig, keyPool, clientFactory, skipCache: true, mock: false, faultRate: 0 };
}

describe('Phase 7 – Explorer, login detection, ask_user, and auth', () => {
  it('detects login walls, signup, forgot-password, and HTTP 403 signals', async () => {
    const roleCtx = await createRoleContext(browser, 'anonymous', { allowPrivateTargets: true });
    try {
      const page = await roleCtx.newPage();
      await page.goto(`${baseUrl}/login`);
      const loginWall = await detectLoginWall(page);
      expect(loginWall.isLoginWall).toBe(true);
      expect(loginWall.hasPasswordField).toBe(true);
      expect(loginWall.hasSignup).toBe(true);
      expect(loginWall.hasForgotPassword).toBe(true);

      const forbiddenRes = await page.goto(`${baseUrl}/admin/reports`);
      const forbiddenWall = await detectLoginWall(page, forbiddenRes);
      expect(forbiddenWall.isLoginWall).toBe(true);
      expect(forbiddenWall.reasons).toContain('http_403');
    } finally {
      await roleCtx.close();
    }
  }, 45_000);

  it('crawls public & authenticated pages after credentials modal, runs passive detectors, and never leaks password', async () => {
    const db = createExplorerDb();
    db.run.url = baseUrl;
    const logLines = [];
    const testLogger = createLogger({ sink: (line) => logLines.push(line) });

    let askTriggered = 0;
    const unsub = subscribe(RUN_ID, (evt) => {
      testLogger.info('event', evt);
      if (evt.type === 'ask_user' && evt.payload?.kind === 'credentials') {
        askTriggered += 1;
        setImmediate(() => {
          submitUserAnswer(RUN_ID, { username: 'qa-owner', password: TEST_PASS }, { db });
        });
      }
    });

    const roleCtx = await createRoleContext(browser, 'user', { allowPrivateTargets: true });
    try {
      const crawlRes = await crawlSite(roleCtx, `${baseUrl}/`, {
        runId: RUN_ID,
        baseOrigin: baseUrl,
        maxPages: 10,
        actionDelayMs: 0,
        db,
        askUserFn: askUser,
        llmOptions: createLoginOperatorLlmOptions(),
      });
      unsub();

      expect(askTriggered).toBe(1);
      expect(crawlRes.authenticatedRoles).toContain('user');

      const visitedUrls = crawlRes.pages.map((p) => new URL(p.url).pathname);
      expect(visitedUrls).toEqual(
        expect.arrayContaining(['/', '/about', '/spa-users', '/admin', '/admin/reports']),
      );
      expect(visitedUrls.every((p) => !p.includes('external.example.test'))).toBe(true);

      // Passive findings appear
      const detectors = new Set(crawlRes.findings.map((f) => f.detector));
      expect(detectors.has('console_error')).toBe(true);
      expect(detectors.has('asset_404')).toBe(true);
      expect(db.findings.length).toBeGreaterThan(0);

      // Events emitted for pages visited and forms discovered
      const pageEvents = db.events.filter(
        (e) => e.type === 'observation' && e.payload?.kind === 'page_visited',
      );
      const formEvents = db.events.filter(
        (e) => e.type === 'observation' && e.payload?.kind === 'form_discovered',
      );
      expect(pageEvents.length).toBeGreaterThanOrEqual(5);
      expect(formEvents.length).toBeGreaterThanOrEqual(2);

      // Build fast-tier site map summary preserving ARIA/controls/links for Planner
      const siteMap = await buildSiteMap(crawlRes.pages, {
        runId: RUN_ID,
        db,
        llmOptions: { mock: true },
      });
      expect(siteMap.pageCount).toBe(crawlRes.pages.length);
      expect(siteMap.llmSummary.summary).toBeTruthy();
      expect(siteMap.pages[0].ariaSnapshot).toBeTruthy();
      expect(Array.isArray(siteMap.pages[0].controls)).toBe(true);
      expect(siteMap.pages[0].controls.length).toBeGreaterThan(0);
      expect(Array.isArray(siteMap.pages[0].links)).toBe(true);

      // Grep ALL events, logs, DB rows, and llm_calls to prove the test password NEVER appears
      const allArtifactsDump = JSON.stringify({
        events: db.events,
        sitePages: db.sitePages,
        findings: db.findings,
        llmCalls: db.llmCalls,
        logLines,
        siteMap,
      });
      expect(allArtifactsDump).not.toContain(TEST_PASS);
    } finally {
      await roleCtx.close();
    }
  }, 60_000);

  it('asks at most maxAttempts (2) on failed login and continues unauthenticated', async () => {
    const db = createExplorerDb();
    const vault = createVault();
    let asks = 0;

    const fakeAsk = async (runId, prompt) => {
      asks += 1;
      vault.set(prompt.role || 'user', { username: 'qa-owner', password: 'WrongPassword!' });
      return { redacted: true, role: prompt.role || 'user' };
    };

    const roleCtx = await createRoleContext(browser, 'user', { allowPrivateTargets: true });
    try {
      const page = await roleCtx.newPage();
      await page.goto(`${baseUrl}/login`);
      const authRes = await authenticateRole({
        runId: RUN_ID,
        page,
        roleContext: roleCtx,
        role: 'user',
        vault,
        askUserFn: fakeAsk,
        db,
        llmOptions: createLoginOperatorLlmOptions(),
        maxAttempts: 2,
      });

      expect(authRes.authenticated).toBe(false);
      expect(authRes.reason).toBe('login_failed');
      expect(asks).toBe(2);
      expect(vault.has('user')).toBe(false);
      expect(
        db.events.some(
          (e) => e.type === 'warning' && /Continuing unauthenticated/i.test(e.payload?.message || ''),
        ),
      ).toBe(true);
    } finally {
      await roleCtx.close();
    }
  }, 45_000);

  it('waits for SPA Loading... hydration to settle and captures standalone controls outside <form>', async () => {
    const spaServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>SPA Create</title></head><body>
        <div id="root"><div class="center-note">Loading…</div></div>
        <script>
          setTimeout(() => {
            document.getElementById('root').innerHTML =
              '<h1>Create Portfolio</h1>' +
              '<label for="pname">Portfolio Name</label><input id="pname" type="text" required />' +
              '<button type="button">Publish</button>';
          }, 250);
        </script>
      </body></html>`);
    });
    await new Promise((resolve) => spaServer.listen(0, '127.0.0.1', resolve));
    const port = spaServer.address().port;
    const spaUrl = `http://127.0.0.1:${port}/`;

    const roleCtx = await createRoleContext(browser, 'user', { allowPrivateTargets: true });
    try {
      const res = await crawlSite(roleCtx, spaUrl, {
        maxPages: 2,
        actionDelayMs: 0,
        noPassive: true,
        autoAuth: false,
      });
      expect(res.pages).toHaveLength(1);
      expect(res.pages[0].ariaSnapshot).toContain('Create Portfolio');
      expect(res.pages[0].controls.some((c) => c.role === 'button' && c.name === 'Publish')).toBe(true);
      expect(res.pages[0].forms).toHaveLength(1);
      expect(res.pages[0].forms[0].synthetic).toBe(true);
      expect(res.pages[0].forms[0].fields[0].label).toBe('Portfolio Name');
    } finally {
      await roleCtx.close();
      await new Promise((resolve) => spaServer.close(resolve));
    }
  }, 30_000);
});
