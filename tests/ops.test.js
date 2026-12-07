import http from 'node:http';
import { chromium } from 'playwright';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTestSuite } from '../src/executor/run-test.js';
import { createKeyPool } from '../src/llm/keypool.js';
import { recordCircuitFailure, resetCircuitBreakers } from '../src/llm/router.js';
import { resetEventState } from '../src/orchestrator/events.js';
import { resetRateLimiters } from '../src/security/ratelimit.js';
import { createApp } from '../src/server/index.js';
import { createRunQueue } from '../src/server/queue.js';

function createOpsMockDb() {
  const runId = 'b0000000-0000-4000-8000-000000000001';
  const now = Date.now();
  const runs = [
    {
      id: runId,
      url: 'https://example.test',
      mode: 'full',
      status: 'done',
      replay_of: null,
      created_at: new Date(now - 60_000).toISOString(),
      started_at: new Date(now - 50_000).toISOString(),
      finished_at: new Date(now - 40_000).toISOString(),
      summary: { total: 2, passed: 2 },
    },
    {
      id: 'b0000000-0000-4000-8000-000000000002',
      url: 'https://example.test/2',
      mode: 'full',
      status: 'failed',
      replay_of: null,
      created_at: new Date(now - 30_000).toISOString(),
      started_at: new Date(now - 20_000).toISOString(),
      finished_at: new Date(now - 10_000).toISOString(),
      summary: { error: '429 rate limit exceeded' },
    },
  ];
  const llmCalls = [
    {
      run_id: runId,
      role: 'planner',
      tier: 'smart',
      provider: 'nvidia',
      model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      key_alias: 'nvidia#1',
      prompt_tokens: 400,
      completion_tokens: 200,
      latency_ms: 800,
      cache_hit: false,
      ok: true,
      error: null,
      created_at: new Date(now - 45_000).toISOString(),
    },
    {
      run_id: runId,
      role: 'explorer',
      tier: 'fast',
      provider: 'groq',
      model: 'openai/gpt-oss-20b',
      key_alias: 'groq#1',
      prompt_tokens: 0,
      completion_tokens: 0,
      latency_ms: 0,
      cache_hit: true,
      ok: true,
      error: null,
      created_at: new Date(now - 46_000).toISOString(),
    },
    {
      run_id: runId,
      role: 'healer',
      tier: 'fast',
      provider: 'groq',
      model: 'openai/gpt-oss-20b',
      key_alias: 'groq#1',
      prompt_tokens: 0,
      completion_tokens: 0,
      latency_ms: 150,
      cache_hit: false,
      ok: false,
      error: '429 Too Many Requests',
      created_at: new Date(now - 44_000).toISOString(),
    },
  ];
  const events = [
    { id: 1, run_id: runId, seq: 1, ts: new Date(now - 50_000).toISOString(), type: 'status', role: 'orchestrator', payload: { state: 'INTAKE' } },
    { id: 2, run_id: runId, seq: 2, ts: new Date(now - 47_000).toISOString(), type: 'status', role: 'explorer', payload: { state: 'EXPLORE' } },
    { id: 3, run_id: runId, seq: 3, ts: new Date(now - 43_000).toISOString(), type: 'status', role: 'planner', payload: { state: 'PLAN' } },
    { id: 4, run_id: runId, seq: 4, ts: new Date(now - 42_000).toISOString(), type: 'heal', role: 'healer', payload: { testId: 'T1', stepIndex: 1 } },
    { id: 5, run_id: runId, seq: 5, ts: new Date(now - 40_000).toISOString(), type: 'status', role: 'orchestrator', payload: { state: 'DONE' } },
  ];

  return {
    runId,
    query: vi.fn(async (sql, params = []) => {
      if (sql.includes('FROM runs ORDER BY')) return { rows: runs };
      if (sql.includes('FROM llm_calls ORDER BY')) return { rows: llmCalls };
      if (sql.includes('FROM agent_events WHERE type IN')) return { rows: [{ type: 'warning', count: 1 }] };
      if (sql.includes('FROM runs WHERE id')) {
        const found = runs.find((r) => r.id === params[0]);
        return { rows: found ? [found] : [] };
      }
      if (sql.includes('FROM agent_events') && sql.includes('ORDER BY seq ASC')) {
        return { rows: events.filter((e) => e.run_id === params[0]) };
      }
      if (sql.includes('FROM llm_calls WHERE run_id')) {
        return { rows: llmCalls.filter((c) => c.run_id === params[0]) };
      }
      if (sql.includes('FROM test_results tr')) return { rows: [{ id: 'tr1', heals: 1 }] };
      if (sql.includes('FROM findings WHERE run_id')) return { rows: [] };
      return { rows: [] };
    }),
  };
}

describe('Phase 11 – Operate metrics, diagnostics, UI, and resilience', () => {
  const cleanups = [];

  beforeEach(() => {
    resetCircuitBreakers();
    resetEventState();
    resetRateLimiters();
  });

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()();
  });

  it('serves /api/ops/summary, /metrics, /api/runs/:id/diagnostics, and renders web/ops.html without leaking keys', async () => {
    const db = createOpsMockDb();
    const keyPool = createKeyPool({
      keysByProvider: { groq: ['gsk_secret_ops_1234'], nvidia: ['nvapi_secret_ops_5678'] },
      rpmByProvider: { groq: 25, nvidia: 30 },
    });
    keyPool.markCooldown('groq', 'groq#1', 15_000);
    recordCircuitFailure('nvidia', '503 upstream');
    recordCircuitFailure('nvidia', '503 upstream');
    recordCircuitFailure('nvidia', '503 upstream');

    const cfg = {
      maxPagesPerRun: 10,
      artifactsDir: 'data/artifacts',
      headless: true,
      viewportWidth: 1366,
      viewportHeight: 768,
      askUserTimeoutMs: 5000,
      allowPrivateTargets: true,
      accessPasscode: '',
      rateLimitRunsPerHour: 20,
      llmMock: true,
    };

    const app = createApp({
      routeDeps: {
        db,
        config: cfg,
        keyPool,
        queueStatus: () => ({ maxConcurrentRuns: 1, activeCount: 1, queuedCount: 2, activeRunIds: [db.runId], queuedRunIds: ['q1', 'q2'] }),
      },
    });
    const apiServer = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    cleanups.push(() => {
      apiServer.closeAllConnections?.();
      return new Promise((r) => apiServer.close(r));
    });
    const baseUrl = `http://127.0.0.1:${apiServer.address().port}`;

    const summaryRes = await fetch(`${baseUrl}/api/ops/summary`);
    expect(summaryRes.status).toBe(200);
    const summaryText = await summaryRes.text();
    expect(summaryText).not.toContain('gsk_secret_ops_1234');
    expect(summaryText).not.toContain('nvapi_secret_ops_5678');

    const summary = JSON.parse(summaryText);
    expect(summary.runs.successRate).toBe(0.5);
    expect(summary.runs.durationP50Ms).toBe(10000);
    expect(summary.llm.totalCalls).toBe(3);
    expect(summary.llm.cacheHitRate).toBeCloseTo(0.3333, 3);
    expect(summary.llm.rateLimit429Count).toBeGreaterThanOrEqual(1);
    expect(summary.health.circuitBreakers.nvidia.open).toBe(true);
    expect(summary.queue.queuedCount).toBe(2);

    const metricsRes = await fetch(`${baseUrl}/metrics`);
    expect(metricsRes.status).toBe(200);
    const metricsText = await metricsRes.text();
    expect(metricsText).toContain('phage_runs_total{status="done"} 1');
    expect(metricsText).toContain('phage_circuit_breaker_open{provider="nvidia"} 1');

    const diagRes = await fetch(`${baseUrl}/api/runs/${db.runId}/diagnostics?download=1`);
    expect(diagRes.status).toBe(200);
    expect(diagRes.headers.get('content-disposition')).toContain('phage-diagnostics-');
    const diag = await diagRes.json();
    expect(diag.timingsPerState.INTAKE).toBe(3000);
    expect(diag.timingsPerState.EXPLORE).toBe(4000);
    expect(diag.heals.count).toBe(1);
    expect(diag.errors).toHaveLength(1);

    const browser = await chromium.launch({ headless: true });
    cleanups.push(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    const consoleErrors = [];
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    await page.goto(`${baseUrl}/ops.html`);
    await page.waitForFunction(() => document.body.textContent.includes('Circuit OPEN'), null, { timeout: 8000 });
    expect(await page.textContent('#ops-success')).toBe('50%');
    expect(await page.textContent('#ops-llm-tbody')).toContain('nvidia#1');
    expect(consoleErrors).toEqual([]);
  }, 25_000);

  it('rejects new runs with 429 when queue depth limit is reached and recovers from browser crashes', async () => {
    let releaseGate;
    const gate = new Promise((r) => {
      releaseGate = r;
    });
    const q = createRunQueue({
      maxConcurrentRuns: 1,
      maxQueueSize: 1,
      runner: async () => gate,
    });
    const db = createOpsMockDb();
    const app = createApp({
      routeDeps: {
        db,
        config: {
          maxPagesPerRun: 5,
          artifactsDir: 'data/artifacts',
          headless: true,
          viewportWidth: 1366,
          viewportHeight: 768,
          askUserTimeoutMs: 5000,
          allowPrivateTargets: true,
          accessPasscode: '',
          rateLimitRunsPerHour: 50,
          llmMock: true,
        },
        enqueue: q.enqueueRun,
        cancel: q.cancelRun,
        queueStatus: q.getQueueStatus,
        maxQueueSize: 1,
      },
    });
    const apiServer = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    cleanups.push(() => {
      releaseGate();
      apiServer.closeAllConnections?.();
      return new Promise((r) => apiServer.close(r));
    });
    const baseUrl = `http://127.0.0.1:${apiServer.address().port}`;

    q.enqueueRun('active-1');
    q.enqueueRun('queued-1');
    const fullRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1:8080', authorization_confirmed: true }),
    });
    expect(fullRes.status).toBe(429);
    const fullBody = await fullRes.json();
    expect(fullBody.error).toContain('queue is full');

    // Browser crash recovery: close browser before suite starts, ensureBrowser relaunches it
    const targetServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><h1>Recovered</h1></body></html>');
    });
    await new Promise((r) => targetServer.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise((r) => targetServer.close(r)));
    const targetUrl = `http://127.0.0.1:${targetServer.address().port}`;

    let browser1 = await chromium.launch({ headless: true });
    await browser1.close();
    let relaunched = null;
    cleanups.push(() => relaunched?.close().catch(() => {}));

    const suiteRes = await runTestSuite({
      runId: 'crash-recover-run',
      testCases: [
        {
          id: 'T1',
          title: 'Recover browser',
          steps: [
            { action: 'navigate', url: '/', intent: 'Open home' },
            { action: 'assert', kind: 'text', expected: 'Recovered', intent: 'Check heading' },
          ],
        },
      ],
      browser: browser1,
      ensureBrowser: async () => {
        relaunched = await chromium.launch({ headless: true });
        return relaunched;
      },
      baseUrl: targetUrl,
      config: { allowPrivateTargets: true, artifactsDir: 'data/artifacts', viewportWidth: 1366, viewportHeight: 768 },
    });

    expect(suiteRes.summary.passed).toBe(1);
    expect(relaunched).not.toBeNull();
  }, 20_000);
});
