import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetEventState } from '../src/orchestrator/events.js';
import { resetRunState } from '../src/orchestrator/run.js';
import { resetRateLimiters } from '../src/security/ratelimit.js';
import { createApp } from '../src/server/index.js';

const RUN_ID = '33333333-3333-4333-8333-333333333333';
const ART_ID = '44444444-4444-4444-8444-444444444444';

function createApiDb(artifactsDir) {
  const runs = new Map();
  const specs = [];
  const events = [];
  const artifacts = new Map();

  return {
    runs,
    specs,
    events,
    artifacts,
    query: vi.fn(async (sql, params = []) => {
      if (sql.includes('INSERT INTO runs')) {
        const row = {
          id: RUN_ID,
          url: params[2],
          mode: params[3],
          status: 'queued',
          authorization_confirmed: params[4],
          consent_training: params[5],
          allow_destructive: params[6],
          config: JSON.parse(params[8]),
          created_at: new Date().toISOString(),
        };
        runs.set(RUN_ID, row);
        return { rows: [row] };
      }
      if (sql.includes('INSERT INTO specs')) {
        const row = { id: 'spec-1', run_id: params[0], format: params[1], filename: params[2], raw_text: params[3] };
        specs.push(row);
        return { rows: [row] };
      }
      if (sql.includes('FROM runs WHERE id')) {
        const r = runs.get(params[0]);
        return { rows: r ? [r] : [] };
      }
      if (sql.includes('FROM runs ')) {
        return { rows: [...runs.values()] };
      }
      if (sql.startsWith('UPDATE runs SET')) {
        const id = params[params.length - 1];
        const r = runs.get(id);
        if (!r) return { rows: [] };
        const m = sql.match(/status = \$(\d+)/);
        if (m) r.status = params[Number(m[1]) - 1];
        return { rows: [r] };
      }
      if (sql.includes('FROM specs WHERE run_id')) return { rows: specs };
      if (sql.includes('FROM artifacts WHERE run_id')) return { rows: [...artifacts.values()] };
      if (sql.includes('FROM artifacts WHERE id')) {
        const art = artifacts.get(params[0]);
        return { rows: art ? [art] : [] };
      }
      if (sql.includes('AS events')) {
        return { rows: [{ events: events.length, findings: 0, test_cases: 0, llm_calls: 0, tokens: 0 }] };
      }
      if (sql.includes('MAX(seq)')) return { rows: [{ max_seq: events.length }] };
      if (sql.includes('FROM agent_events')) return { rows: events };
      if (sql.includes('INSERT INTO agent_events')) {
        const row = { id: params[1], run_id: params[0], seq: params[1], ts: new Date(), type: params[2], role: params[3], payload: JSON.parse(params[4]) };
        events.push(row);
        return { rows: [row] };
      }
      return { rows: [] };
    }),
    seedArtifact: async (relPath, content = 'png') => {
      const full = path.join(artifactsDir, relPath);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, content);
      artifacts.set(ART_ID, { id: ART_ID, run_id: RUN_ID, kind: 'screenshot', path: relPath });
    },
  };
}

async function startTestServer(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('server/routes', () => {
  const cleanups = [];

  afterEach(async () => {
    resetRateLimiters();
    resetRunState();
    resetEventState();
    while (cleanups.length) {
      const fn = cleanups.pop();
      await fn();
    }
  });

  it('rejects runs without authorization_confirmed or blocked SSRF URLs, and accepts valid multipart runs', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'phage-srv-'));
    const db = createApiDb(tmpDir);
    const enqueued = [];
    const app = createApp({
      routeDeps: {
        db,
        config: { maxPagesPerRun: 40, artifactsDir: tmpDir, allowPrivateTargets: false, accessPasscode: '', rateLimitRunsPerHour: 10, llmMock: true },
        assertTargetUrl: async (url) => {
          if (url.includes('127.0.0.1')) {
            const { SsrfError } = await import('../src/security/ssrf.js');
            throw new SsrfError('Target IP address is blocked: 127.0.0.1');
          }
          return new URL(url);
        },
        enqueue: (id) => {
          enqueued.push(id);
          return { activeCount: 1, queuedCount: 0 };
        },
        queueStatus: () => ({ activeCount: 0, queuedCount: 0 }),
      },
    });
    const { server, baseUrl } = await startTestServer(app);
    cleanups.push(
      () => new Promise((r) => server.close(r)),
      () => fs.rm(tmpDir, { recursive: true, force: true }),
    );

    const badRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.test', authorization_confirmed: false }),
    });
    expect(badRes.status).toBe(400);

    const ssrfRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1:8080', authorization_confirmed: true }),
    });
    expect(ssrfRes.status).toBe(400);
    expect((await ssrfRes.json()).error).toMatch(/blocked/i);

    const form = new FormData();
    form.set('url', 'https://example.test');
    form.set('authorization_confirmed', 'true');
    form.set('consent_training', 'true');
    form.set('spec_text', 'User can log in');
    form.append('specFiles', new Blob(['# Spec\n- Check header'], { type: 'text/markdown' }), 'spec.md');

    const okRes = await fetch(`${baseUrl}/api/runs`, { method: 'POST', body: form });
    expect(okRes.status).toBe(201);
    const body = await okRes.json();
    expect(body.run.id).toBe(RUN_ID);
    expect(enqueued).toEqual([RUN_ID]);
    expect(db.specs).toHaveLength(2);
  });

  it('serves run details, test-ask/answer, cancel, and artifacts safely', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'phage-art-'));
    const db = createApiDb(tmpDir);
    db.runs.set(RUN_ID, { id: RUN_ID, url: 'https://example.test', status: 'running', config: {} });
    await db.seedArtifact(`${RUN_ID}/shot.png`, 'PNGDATA');

    const cancelMock = vi.fn(async () => ({ ok: true, where: 'active' }));
    const app = createApp({
      routeDeps: {
        db,
        config: { maxPagesPerRun: 40, artifactsDir: tmpDir, accessPasscode: '', allowPrivateTargets: true, rateLimitRunsPerHour: 10 },
        cancel: cancelMock,
        queueStatus: () => ({ activeCount: 1, queuedCount: 0 }),
      },
    });
    const { server, baseUrl } = await startTestServer(app);
    cleanups.push(
      () => new Promise((r) => server.close(r)),
      () => fs.rm(tmpDir, { recursive: true, force: true }),
    );

    const listRes = await fetch(`${baseUrl}/api/runs`);
    expect(listRes.status).toBe(200);
    expect((await listRes.json()).runs).toHaveLength(1);

    const askRes = await fetch(`${baseUrl}/api/runs/${RUN_ID}/test-ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'info', question: 'Confirm?', fields: ['note'] }),
    });
    expect(askRes.status).toBe(200);

    const getRes = await fetch(`${baseUrl}/api/runs/${RUN_ID}`);
    const getBody = await getRes.json();
    expect(getBody.pendingAsk.question).toBe('Confirm?');
    expect(db.query.mock.calls.some(([sql]) => String(sql).includes('ORDER BY seq DESC'))).toBe(true);

    const beforeReportRunSelects = db.query.mock.calls.filter(([sql]) => String(sql).includes('FROM runs WHERE id')).length;
    const reportRes = await fetch(`${baseUrl}/api/runs/${RUN_ID}/report`);
    expect(reportRes.status).toBe(200);
    const afterReportRunSelects = db.query.mock.calls.filter(([sql]) => String(sql).includes('FROM runs WHERE id')).length;
    expect(afterReportRunSelects - beforeReportRunSelects).toBe(1);

    const ansRes = await fetch(`${baseUrl}/api/runs/${RUN_ID}/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ answers: { note: 'Proceed' } }),
    });
    expect(ansRes.status).toBe(200);

    const cancelRes = await fetch(`${baseUrl}/api/runs/${RUN_ID}/cancel`, { method: 'POST' });
    expect(cancelRes.status).toBe(200);
    expect(cancelMock).toHaveBeenCalledWith(RUN_ID, { db });

    const artRes = await fetch(`${baseUrl}/api/artifacts/${ART_ID}`);
    expect(artRes.status).toBe(200);
    expect(await artRes.text()).toBe('PNGDATA');
  });

  it('exposes unauthenticated /healthz and /api/health endpoints even when ACCESS_PASSCODE is set', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'phage-health-'));
    const app = createApp({
      routeDeps: {
        db: createApiDb(tmpDir),
        config: {
          maxPagesPerRun: 40,
          artifactsDir: tmpDir,
          accessPasscode: 'secret-passcode',
          appSecret: 'secret-hmac',
          allowPrivateTargets: false,
          rateLimitRunsPerHour: 10,
        },
      },
    });
    const { server, baseUrl } = await startTestServer(app);
    cleanups.push(
      () => new Promise((r) => server.close(r)),
      () => fs.rm(tmpDir, { recursive: true, force: true }),
    );

    for (const healthPath of ['/healthz', '/api/health']) {
      const res = await fetch(`${baseUrl}${healthPath}`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ ok: true, service: 'phage' });
      const csp = res.headers.get('content-security-policy') || '';
      expect(csp).toContain("frame-ancestors 'self' https://infriqa.ai https://*.infriqa.ai");
      expect(res.headers.get('x-frame-options')).toBeNull();
    }

    for (const iconPath of ['/favicon.ico', '/favicon.svg']) {
      const iconRes = await fetch(`${baseUrl}${iconPath}`, { redirect: 'manual' });
      expect(iconRes.status).toBe(200);
      expect(iconRes.headers.get('content-type')).toContain('image/svg+xml');
    }
  });
});
