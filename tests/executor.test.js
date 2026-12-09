import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { launchBrowser } from '../src/browser/session.js';
import { createVault } from '../src/browser/vault.js';
import { locateElement } from '../src/executor/locate.js';
import { runTestCase, runTestSuite } from '../src/executor/run-test.js';
import { resetBudget } from '../src/llm/budget.js';
import { resetMemoryCache } from '../src/llm/cache.js';
import { createKeyPool } from '../src/llm/keypool.js';
import { loadLlmConfig } from '../src/llm/providers.js';
import { resetCircuitBreakers } from '../src/llm/router.js';
import { resetEventState } from '../src/orchestrator/events.js';
import { executeRun, resetRunState } from '../src/orchestrator/run.js';
import { resetRateLimiters } from '../src/security/ratelimit.js';
import { createApp } from '../src/server/index.js';
import { createRunQueue } from '../src/server/queue.js';

function createExecutorMockDb() {
  const runs = new Map();
  const specs = [];
  const testCases = [];
  const testResults = [];
  const artifacts = new Map();
  const llmCalls = [];
  const events = [];
  let runSeq = 0;
  let tcSeq = 0;
  let artSeq = 0;

  return {
    runs,
    specs,
    testCases,
    testResults,
    artifacts,
    llmCalls,
    events,
    query: vi.fn(async (sql, params = []) => {
      if (sql.includes('INSERT INTO runs')) {
        runSeq += 1;
        const id = `90000000-0000-4000-8000-${String(runSeq).padStart(12, '0')}`;
        const row = {
          id,
          url: params[2],
          mode: params[3],
          status: 'queued',
          authorization_confirmed: params[4],
          consent_training: params[5],
          allow_destructive: params[6],
          config: JSON.parse(params[8] || '{}'),
          replay_of: params[9] || null,
          summary: null,
        };
        runs.set(id, row);
        return { rows: [{ ...row }] };
      }
      if (sql.includes('FROM runs WHERE id')) {
        const r = runs.get(params[0]);
        return { rows: r ? [{ ...r }] : [] };
      }
      if (sql.startsWith('UPDATE runs SET')) {
        const id = params[params.length - 1];
        const row = runs.get(id);
        if (!row) return { rows: [] };
        for (const col of ['status', 'started_at', 'finished_at', 'summary']) {
          const m = sql.match(new RegExp(`${col} = \\$(\\d+)`));
          if (m) {
            const val = params[Number(m[1]) - 1];
            row[col] = col === 'summary' && typeof val === 'string' ? JSON.parse(val) : val;
          }
        }
        return { rows: [{ ...row }] };
      }
      if (sql.includes('INSERT INTO specs')) {
        const row = { id: `spec-${specs.length + 1}`, run_id: params[0], format: params[1], requirements: JSON.parse(params[4]) };
        specs.push(row);
        return { rows: [row] };
      }
      if (sql.includes('FROM specs WHERE run_id')) {
        return { rows: specs.filter((s) => s.run_id === params[0]) };
      }
      if (sql.includes('INSERT INTO test_cases')) {
        tcSeq += 1;
        const id = `91000000-0000-4000-8000-${String(tcSeq).padStart(12, '0')}`;
        const row = {
          id,
          run_id: params[0],
          local_id: params[1],
          requirement_id: params[2],
          title: params[3],
          category: params[4],
          priority: params[5],
          preconditions: JSON.parse(params[6] || '{}'),
          steps: JSON.parse(params[7]),
          origin: params[8],
          model: params[9],
          prompt_version: params[10],
        };
        testCases.push(row);
        return { rows: [{ ...row }] };
      }
      if (sql.includes('FROM test_cases WHERE run_id')) {
        return { rows: testCases.filter((t) => t.run_id === params[0]) };
      }
      if (sql.includes('UPDATE test_cases SET steps')) {
        const tc = testCases.find((t) => t.id === params[1]);
        if (!tc) return { rows: [] };
        tc.steps = JSON.parse(params[0]);
        return { rows: [{ ...tc }] };
      }
      if (sql.includes('INSERT INTO test_results')) {
        const row = {
          id: `res-${testResults.length + 1}`,
          test_case_id: params[0],
          attempt: params[1],
          status: params[2],
          duration_ms: params[3],
          failed_step: params[4],
          error: params[5],
          heals: params[6],
          evidence: JSON.parse(params[7] || 'null'),
          screenshot_artifact_id: params[8],
        };
        testResults.push(row);
        return { rows: [row] };
      }
      if (sql.includes('INSERT INTO artifacts')) {
        artSeq += 1;
        const id = `92000000-0000-4000-8000-${String(artSeq).padStart(12, '0')}`;
        const row = { id, run_id: params[0], kind: params[1], path: params[3], bytes: params[4] };
        artifacts.set(id, row);
        return { rows: [row] };
      }
      if (sql.includes('INSERT INTO llm_calls')) {
        const row = { id: `llm-${llmCalls.length + 1}`, run_id: params[0], role: params[1], tier: params[2], model: params[4] };
        llmCalls.push(row);
        return { rows: [row] };
      }
      if (sql.includes('MAX(seq)')) {
        return { rows: [{ max_seq: events.filter((e) => e.run_id === params[0]).length }] };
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
let tmpDir;

beforeAll(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'phage-exec-'));
  server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    if (reqUrl.pathname === '/login') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <html><head><title>Login</title></head><body>
          <form onsubmit="event.preventDefault(); document.cookie='session=ok'; document.getElementById('status').textContent='Logged in';">
            <label for="email">Email</label><input id="email" name="email" type="email" />
            <label for="pass">Password</label><input id="pass" name="password" type="password" />
            <button type="submit">Sign In Now</button>
          </form>
          <div id="status"></div>
        </body></html>
      `);
      return;
    }
    if (reqUrl.pathname === '/broken') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <html><head><title>Broken</title></head><body>
          <button onclick="console.error('Boom console error'); document.getElementById('msg').textContent='Continue clicked';">Continue</button>
          <div id="msg">Idle</div>
        </body></html>
      `);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`
      <html><head><title>Home</title></head><body>
        <h1>Welcome Home</h1>
        <button onclick="document.getElementById('out').textContent='Done'">Proceed</button>
        <div id="out">Waiting</div>
      </body></html>
    `);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await launchBrowser({ headless: true });
}, 30_000);

afterAll(async () => {
  await browser?.close().catch(() => {});
  await new Promise((r) => server?.close(r));
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}, 30_000);

beforeEach(() => {
  resetBudget();
  resetMemoryCache();
  resetCircuitBreakers();
  resetEventState();
  resetRunState();
  resetRateLimiters();
});

describe('Phase 9 – Executor, healer, operator, and replay', () => {
  afterEach(() => {
    resetRunState();
  });

  it('resolves exact and fuzzy semantic locators without LLM calls', async () => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(`${baseUrl}/login`);

    const exact = await locateElement(page, { by: 'label', value: 'Email' });
    expect(exact.ok).toBe(true);
    expect(exact.strategy).toBe('exact');

    const fuzzy = await locateElement(page, { by: 'role', value: 'button', name: 'sign in' });
    expect(fuzzy.ok).toBe(true);
    expect(fuzzy.strategy).toBe('fuzzy');
    expect(fuzzy.semanticLocator.name).toBe('Sign In Now');
    await ctx.close();
  });

  it('heals a deliberately perturbed locator via fast-tier healer, emits heal event, and captures failure evidence on unhealable steps', async () => {
    const db = createExecutorMockDb();
    const runId = '90000000-0000-4000-8000-000000000099';
    const tcId = '91000000-0000-4000-8000-000000000099';
    db.testCases.push({
      id: tcId,
      run_id: runId,
      local_id: 'T1',
      title: 'Heal Continue button',
      steps: [
        { action: 'navigate', url: '/broken', intent: 'Open broken page' },
        { action: 'click', target: { by: 'role', value: 'button', name: 'Submit Payment' }, intent: 'Click button' },
        { action: 'assert', kind: 'text', expected: 'Continue clicked', intent: 'Verify click effect' },
      ],
    });

    const healRes = await runTestCase({
      runId,
      testCase: { ...db.testCases[0], dbId: tcId },
      browser,
      baseUrl,
      artifactsDir: tmpDir,
      db,
      llmOptions: { mock: true },
      config: { allowPrivateTargets: true, artifactsDir: tmpDir, viewportWidth: 1366, viewportHeight: 768 },
    });

    expect(healRes.status).toBe('pass');
    expect(healRes.heals).toBe(1);
    expect(db.events.some((e) => e.type === 'heal' && e.payload.ref === 'e1')).toBe(true);
    expect(db.events.some((e) => e.type === 'test_pass')).toBe(true);
    expect(db.testCases[0].steps[1].target.name).toBe('Continue');
    expect(db.testResults[0].heals).toBe(1);

    // Failing test captures console error, trimmed DOM, and screenshot artifact
    const failTcId = '91000000-0000-4000-8000-000000000098';
    db.testCases.push({ id: failTcId, run_id: runId, local_id: 'T2', title: 'Failing assert', steps: [] });
    const failRes = await runTestCase({
      runId,
      testCase: {
        id: 'T2',
        dbId: failTcId,
        title: 'Failing assert',
        steps: [
          { action: 'navigate', url: '/broken', intent: 'Open broken page' },
          { action: 'click', target: { by: 'role', value: 'button', name: 'Continue' }, intent: 'Trigger console error' },
          { action: 'assert', kind: 'text', expected: 'Nonexistent text', timeoutMs: 300, intent: 'Fail assert' },
        ],
      },
      browser,
      baseUrl,
      artifactsDir: tmpDir,
      db,
      llmOptions: { mock: true },
      config: { allowPrivateTargets: true, artifactsDir: tmpDir, viewportWidth: 1366, viewportHeight: 768 },
    });

    expect(failRes.status).toBe('fail');
    expect(failRes.failedStep).toBe(2);
    expect(failRes.evidence.consoleErrors).toContain('Boom console error');
    expect(failRes.evidence.trimmedDom).toContain('Continue clicked');
    expect(failRes.screenshotArtifactId).toBeTruthy();
    expect(db.events.some((e) => e.type === 'test_fail' && e.payload.screenshotUrl)).toBe(true);

    // Rerun attempt 2 writes a distinct screenshot artifact path instead of overwriting attempt 1.
    const rerunFailRes = await runTestCase({
      runId,
      attempt: 2,
      testCase: {
        id: 'T2',
        dbId: failTcId,
        title: 'Failing assert',
        steps: [
          { action: 'navigate', url: '/broken', intent: 'Open broken page' },
          { action: 'click', target: { by: 'role', value: 'button', name: 'Continue' }, intent: 'Trigger console error' },
          { action: 'assert', kind: 'text', expected: 'Nonexistent text', timeoutMs: 300, intent: 'Fail assert' },
        ],
      },
      browser,
      baseUrl,
      artifactsDir: tmpDir,
      db,
      llmOptions: { mock: true },
      config: { allowPrivateTargets: true, artifactsDir: tmpDir, viewportWidth: 1366, viewportHeight: 768 },
    });
    expect(rerunFailRes.status).toBe('fail');
    const paths = [...db.artifacts.values()].map((a) => a.path.replace(/\\/g, '/'));
    expect(paths).toContain(`${runId}/fail-T2-step-2.png`);
    expect(paths).toContain(`${runId}/fail-T2-step-2-attempt-2.png`);
  });

  it('runs intent-only steps via operator with fast->smart escalation and converts refs to semantic locators', async () => {
    const db = createExecutorMockDb();
    const keyPool = createKeyPool({ keysByProvider: { groq: ['gsk_test'], nvidia: ['nvapi_test'] }, rpmByProvider: { groq: 50, nvidia: 50 } });

    const seenTiers = [];
    const responses = [
      { intent: 'Try nonexistent ref', action: { action: 'click', ref: 'e99', intent: 'Bad ref' } },
      { intent: 'Try nonexistent ref again', action: { action: 'click', ref: 'e98', intent: 'Bad ref 2' } },
      { intent: 'Click Proceed button via ref', action: { action: 'click', ref: 'e2', intent: 'Click Proceed' } },
      { intent: 'Finish operator goal', action: { action: 'finish', status: 'pass', summary: 'Proceed clicked' } },
    ];
    let idx = 0;
    const clientFactory = (_provider) => ({
      chat: {
        completions: {
          create: async (params) => {
            seenTiers.push(params.model);
            const reply = responses[idx++] || responses[responses.length - 1];
            return {
              choices: [{ message: { content: JSON.stringify(reply) } }],
              usage: { prompt_tokens: 40, completion_tokens: 30 },
            };
          },
        },
      },
    });

    const tcId = '91000000-0000-4000-8000-000000000077';
    db.testCases.push({ id: tcId, run_id: 'r-op', local_id: 'T-OP', title: 'Operator step', steps: [] });

    const res = await runTestCase({
      runId: 'r-op',
      testCase: {
        id: 'T-OP',
        dbId: tcId,
        title: 'Operator step',
        steps: [
          { action: 'navigate', url: '/', intent: 'Open home' },
          { action: 'intent', intent: 'Click the Proceed button' },
          { action: 'assert', kind: 'text', expected: 'Done', intent: 'Verify Proceed updated output' },
        ],
      },
      browser,
      baseUrl,
      artifactsDir: tmpDir,
      db,
      llmOptions: { mock: false, keyPool, clientFactory, skipCache: true },
      config: { allowPrivateTargets: true, artifactsDir: tmpDir, viewportWidth: 1366, viewportHeight: 768 },
    });

    const llmCfg = loadLlmConfig();
    expect(res.status).toBe('pass');
    expect(seenTiers.slice(0, 2)).toEqual([llmCfg.tiers.fast[0].model, llmCfg.tiers.fast[0].model]);
    expect(seenTiers[2]).toBe(llmCfg.tiers.smart[0].model);
    expect(res.steps[1]).toMatchObject({ action: 'click', target: { by: 'role', value: 'button', name: 'Proceed' } });
    expect(db.testCases[0].steps[1].target).toEqual({ by: 'role', value: 'button', name: 'Proceed' });
  });

  it('runs suites concurrently with role preconditions and replays saved tests via POST /api/runs with 0 planner calls', async () => {
    const db = createExecutorMockDb();
    const vault = createVault();
    vault.set('user', { username: 'alice@example.test', password: 'SecretPassword!' });

    // 1) Suite concurrency + authenticated storageState reuse
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(`${baseUrl}/login`);
    await page.getByLabel('Email').fill('alice@example.test');
    await page.getByLabel('Password').fill('SecretPassword!');
    await page.getByRole('button', { name: 'Sign In Now' }).click();
    const authState = await ctx.storageState();
    await ctx.close();

    const suiteRes = await runTestSuite({
      runId: 'suite-1',
      testCases: [
        {
          id: 'T-A',
          title: 'Home test',
          steps: [
            { action: 'navigate', url: '/', intent: 'Open home' },
            { action: 'assert', kind: 'text', expected: 'Welcome Home', intent: 'Verify heading' },
          ],
        },
        {
          id: 'T-B',
          title: 'Auth precondition test',
          preconditions: { role: 'user' },
          steps: [
            { action: 'click', target: { by: 'role', value: 'button', name: 'Proceed' }, intent: 'Click Proceed' },
            { action: 'assert', kind: 'text', expected: 'Done', intent: 'Verify Done' },
          ],
        },
      ],
      browser,
      baseUrl,
      concurrency: 2,
      roleStorageStates: new Map([['user', authState]]),
      vault,
      artifactsDir: tmpDir,
      config: { allowPrivateTargets: true, artifactsDir: tmpDir, viewportWidth: 1366, viewportHeight: 768 },
    });
    expect(suiteRes.summary.total).toBe(2);
    expect(suiteRes.summary.passed).toBe(2);

    // 2) Replay via POST /api/runs { replay_of } makes 0 planner LLM calls
    const sourceRunRes = await db.query(
      `INSERT INTO runs (project_id, experiment_id, url, mode, authorization_confirmed, consent_training, allow_destructive, agent_version, config, replay_of)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10) RETURNING *`,
      [null, null, baseUrl, 'full', true, false, false, null, '{}', null],
    );
    const sourceRunId = sourceRunRes.rows[0].id;
    await db.query(
      `INSERT INTO test_cases (run_id, local_id, requirement_id, title, category, priority, preconditions, steps, origin, model, prompt_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11) RETURNING *`,
      [
        sourceRunId,
        'T1',
        'R1',
        'Replay home assertion',
        'functional',
        'high',
        '{}',
        JSON.stringify([
          { action: 'navigate', url: '/', intent: 'Open home' },
          { action: 'click', target: { by: 'role', value: 'button', name: 'Proceed' }, intent: 'Click Proceed' },
          { action: 'assert', kind: 'text', expected: 'Done', intent: 'Check Done' },
        ]),
        'planner',
        'mock',
        '3',
      ],
    );

    const cfg = {
      maxPagesPerRun: 5,
      artifactsDir: tmpDir,
      headless: true,
      viewportWidth: 1366,
      viewportHeight: 768,
      actionDelayMs: 50,
      askUserTimeoutMs: 5000,
      allowPrivateTargets: true,
      accessPasscode: '',
      rateLimitRunsPerHour: 20,
      llmMock: true,
    };
    const queue = createRunQueue({ maxConcurrentRuns: 1, db, config: cfg });
    const app = createApp({
      routeDeps: { db, config: cfg, enqueue: queue.enqueueRun, cancel: queue.cancelRun, queueStatus: queue.getQueueStatus },
    });
    const apiServer = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const apiUrl = `http://127.0.0.1:${apiServer.address().port}`;
      const resp = await fetch(`${apiUrl}/api/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ replay_of: sourceRunId, authorization_confirmed: true }),
      });
      expect(resp.status).toBe(201);
      const created = await resp.json();
      expect(created.run.mode).toBe('replay');
      expect(created.run.replay_of).toBe(sourceRunId);

      // Wait for queued replay run to finish
      for (let i = 0; i < 200; i += 1) {
        const cur = db.runs.get(created.run.id);
        if (cur?.status === 'done' || cur?.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 150));
      }

      const replayRun = db.runs.get(created.run.id);
      expect(replayRun.status).toBe('done');
      expect(replayRun.summary.passed).toBe(1);
      expect(db.llmCalls.filter((c) => c.run_id === created.run.id && c.role === 'planner')).toHaveLength(0);
    } finally {
      apiServer.closeAllConnections?.();
      await new Promise((r) => apiServer.close(r));
    }
  }, 60_000);
});
