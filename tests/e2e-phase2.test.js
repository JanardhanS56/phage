import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetEventState } from '../src/orchestrator/events.js';
import { resetRunState } from '../src/orchestrator/run.js';
import { resetRateLimiters } from '../src/security/ratelimit.js';
import { createApp } from '../src/server/index.js';
import { createRunQueue } from '../src/server/queue.js';
import { resetSseState } from '../src/server/sse.js';

function createMemoryDb() {
  const runs = new Map();
  const specs = [];
  const artifacts = new Map();
  const events = [];
  let runCounter = 0;
  let artCounter = 0;

  return {
    runs,
    events,
    query: vi.fn(async (sql, params = []) => {
      if (sql.includes('INSERT INTO runs')) {
        runCounter += 1;
        const id = `10000000-0000-4000-8000-${String(runCounter).padStart(12, '0')}`;
        const row = {
          id,
          url: params[2],
          mode: params[3],
          status: 'queued',
          authorization_confirmed: params[4],
          consent_training: params[5],
          allow_destructive: params[6],
          config: JSON.parse(params[8]),
          created_at: new Date().toISOString(),
          started_at: null,
          finished_at: null,
          summary: null,
        };
        runs.set(id, row);
        return { rows: [{ ...row }] };
      }
      if (sql.includes('INSERT INTO specs')) {
        const row = { id: `spec-${specs.length + 1}`, run_id: params[0], format: params[1] };
        specs.push(row);
        return { rows: [row] };
      }
      if (sql.includes('FROM runs WHERE id')) {
        const row = runs.get(params[0]);
        return { rows: row ? [{ ...row }] : [] };
      }
      if (sql.includes('FROM runs ')) {
        return { rows: [...runs.values()].reverse() };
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
      if (sql.includes('FROM specs WHERE run_id')) {
        return { rows: specs.filter((s) => s.run_id === params[0]) };
      }
      if (sql.includes('FROM artifacts WHERE run_id')) {
        return { rows: [...artifacts.values()].filter((a) => a.run_id === params[0]) };
      }
      if (sql.includes('FROM artifacts WHERE id')) {
        const art = artifacts.get(params[0]);
        return { rows: art ? [art] : [] };
      }
      if (sql.includes('INSERT INTO artifacts')) {
        artCounter += 1;
        const id = `20000000-0000-4000-8000-${String(artCounter).padStart(12, '0')}`;
        const row = { id, run_id: params[0], kind: params[1], path: params[3], bytes: params[4] };
        artifacts.set(id, row);
        return { rows: [row] };
      }
      if (sql.includes('AS events')) {
        const runEvents = events.filter((e) => e.run_id === params[0]);
        return { rows: [{ events: runEvents.length, findings: 0, test_cases: 0, llm_calls: 0, tokens: 0 }] };
      }
      if (sql.includes('MAX(seq)')) {
        const maxSeq = events
          .filter((e) => e.run_id === params[0])
          .reduce((m, e) => Math.max(m, e.seq), 0);
        return { rows: [{ max_seq: maxSeq }] };
      }
      if (sql.includes('FROM agent_events')) {
        const [runId, since] = params;
        return { rows: events.filter((e) => e.run_id === runId && e.seq > since) };
      }
      if (sql.includes('INSERT INTO agent_events')) {
        const [runId, seq, type, role, payloadJson] = params;
        const row = {
          id: events.length + 1,
          run_id: runId,
          seq,
          ts: new Date().toISOString(),
          type,
          role,
          payload: JSON.parse(payloadJson),
        };
        events.push(row);
        return { rows: [row] };
      }
      return { rows: [] };
    }),
  };
}

describe('Phase 2 UI & server end-to-end', () => {
  const cleanups = [];

  afterEach(async () => {
    resetRateLimiters();
    resetRunState();
    resetEventState();
    resetSseState();
    while (cleanups.length) {
      await cleanups.pop()();
    }
  });

  it('creates run, streams live events, restores on refresh, handles ask_user and cancel', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'phage-e2e-'));
    const db = createMemoryDb();

    const targetServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><head><title>Fixture App</title></head><body><h1>Fixture App</h1><button>Go</button></body></html>');
    });
    await new Promise((r) => targetServer.listen(0, '127.0.0.1', r));
    const targetUrl = `http://127.0.0.1:${targetServer.address().port}/`;

    const queue = createRunQueue({ maxConcurrentRuns: 1, db });
    const app = createApp({
      routeDeps: {
        db,
        config: { maxPagesPerRun: 40, artifactsDir: tmpDir, headless: true, viewportWidth: 1366, viewportHeight: 768, askUserTimeoutMs: 10000, allowPrivateTargets: true, accessPasscode: '', rateLimitRunsPerHour: 10, llmMock: true },
        enqueue: queue.enqueueRun,
        cancel: queue.cancelRun,
        queueStatus: queue.getQueueStatus,
      },
    });
    const apiServer = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${apiServer.address().port}`;
    const browser = await chromium.launch({ headless: true });

    cleanups.push(
      () => fs.rm(tmpDir, { recursive: true, force: true }),
      () => new Promise((r) => targetServer.close(r)),
      () => {
        apiServer.closeAllConnections?.();
        return new Promise((r) => apiServer.close(r));
      },
      () => browser.close(),
    );

    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    const consoleErrors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.goto(baseUrl);
    await page.fill('#url', targetUrl);
    await page.fill('#specText', 'Fixture App should show heading');
    await page.check('#authorizationConfirmed');
    await page.click('#submit-btn');

    await page.waitForURL(/\/run\.html\?id=/, { timeout: 15000 });
    await page.waitForFunction(() => document.body.innerText.includes('DONE'), null, { timeout: 90000 });
    await page.waitForSelector('#screenshot-frame img', { timeout: 8000 });
    const logTextBefore = await page.textContent('#log-console');
    expect(logTextBefore).toContain('observation');

    // Refresh restores log from DB
    await page.reload();
    await page.waitForFunction(() => document.body.innerText.includes('observation'), null, { timeout: 8000 });

    // Debug ask_user trigger is hidden by default and enabled via ?debug=1
    expect(await page.locator('#test-ask-btn').isVisible()).toBe(false);
    await page.goto(`${page.url()}&debug=1`);
    await page.waitForSelector('#test-ask-btn');
    await page.click('#test-ask-btn');
    await page.waitForSelector('#ask-modal:not(.hidden)', { timeout: 8000 });
    await page.fill('#ask-fields input', 'Confirmed from UI');
    await page.click('#ask-submit-btn');
    await page.waitForSelector('#ask-modal', { state: 'hidden', timeout: 8000 });

    // History lists the run
    await page.goto(`${baseUrl}/history.html`);
    await page.waitForFunction((u) => document.body.innerText.includes(u), targetUrl, { timeout: 8000 });

    // Verify cancel works on a waiting/paused run
    const createRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: targetUrl, authorization_confirmed: true, test_ask_user: true }),
    });
    const created = await createRes.json();
    await page.goto(`${baseUrl}/run.html?id=${created.run.id}`);
    await page.waitForSelector('#ask-modal:not(.hidden)', { timeout: 8000 });
    await page.click('#ask-dismiss-btn');
    await page.click('#cancel-btn');
    await page.waitForFunction(() => document.body.innerText.includes('CANCELLED'), null, { timeout: 8000 });

    expect(consoleErrors).toEqual([]);
  }, 120_000);
});
