import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chromium } from 'playwright';
import { z } from 'zod';
import { crawlSite } from '../src/explorer/crawl.js';
import { createKeyPool } from '../src/llm/keypool.js';
import { complete, resetCircuitBreakers } from '../src/llm/router.js';
import {
  classifyNavigationError,
  detectBotBlockSignals,
  getMissingLlmKeysStatus,
} from '../src/orchestrator/errors.js';
import { resetEventState } from '../src/orchestrator/events.js';
import { createApp } from '../src/server/index.js';
import { resetRateLimiters } from '../src/security/ratelimit.js';

describe('Phase 14 – Error handling polish and UI banners', () => {
  const cleanups = [];

  afterEach(async () => {
    resetCircuitBreakers();
    resetRateLimiters();
    resetEventState();
    while (cleanups.length) await cleanups.pop()();
  });

  it('classifies unreachable URLs, TLS certificate errors, and bot-block interstitials cleanly', () => {
    const unreachable = classifyNavigationError(
      new Error('page.goto: net::ERR_NAME_NOT_RESOLVED at https://missing.invalid/'),
      { url: 'https://missing.invalid/' },
    );
    expect(unreachable?.kind).toBe('unreachable');
    expect(unreachable?.message).toContain('Target URL is unreachable');

    const tls = classifyNavigationError(
      new Error('page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://badssl.test/'),
      { url: 'https://badssl.test/' },
    );
    expect(tls?.kind).toBe('tls_error');
    expect(tls?.message).toContain('TLS/SSL certificate error');

    const bot = detectBotBlockSignals({
      statusCode: 403,
      title: 'Just a moment...',
      bodyText: 'Checking your browser before accessing this site (cf-turnstile)',
    });
    expect(bot.blocked).toBe(true);
    expect(bot.reason).toContain('anti-bot challenge');
  });

  it('records bot_blocked finding & warning during crawlSite without crashing', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><head><title>Just a moment...</title></head><body>Checking your browser before accessing</body></html>');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    cleanups.push(() => new Promise((r) => server.close(r)));

    const events = [];
    const db = {
      query: vi.fn(async (sql, params = []) => {
        if (sql.includes('MAX(seq)')) return { rows: [{ max_seq: events.length }] };
        if (sql.includes('INSERT INTO agent_events')) {
          const row = { seq: params[1], type: params[2], role: params[3], payload: JSON.parse(params[4]) };
          events.push(row);
          return { rows: [row] };
        }
        return { rows: [{ id: 'row-1' }] };
      }),
    };

    const browser = await chromium.launch({ headless: true });
    cleanups.push(() => browser.close());

    const result = await crawlSite(browser, baseUrl, {
      runId: '77777777-7777-4777-8777-000000000001',
      maxPages: 2,
      allowPrivateTargets: true,
      autoAuth: false,
      db,
    });

    expect(result.findings.some((f) => f.detector === 'bot_block')).toBe(true);
    expect(events.some((e) => e.type === 'warning' && e.payload?.kind === 'bot_blocked')).toBe(true);
  });

  it('exposes /api/system/status missing-keys warning without secrets and emits RATE_LIMITED status when all keys cool down', async () => {
    const statusWarn = getMissingLlmKeysStatus({
      nvidiaApiKeys: [],
      openrouterApiKeys: [],
      groqApiKeys: [],
      llmMock: false,
    });
    expect(statusWarn.needsKeyWarning).toBe(true);

    const statusOk = getMissingLlmKeysStatus({
      nvidiaApiKeys: ['nvapi-secret-do-not-expose'],
      openrouterApiKeys: [],
      groqApiKeys: [],
      llmMock: false,
    });
    expect(statusOk.needsKeyWarning).toBe(false);
    expect(statusOk.configuredProviders).toEqual(['nvidia']);
    expect(JSON.stringify(statusOk)).not.toContain('nvapi-secret');

    const app = createApp({
      routeDeps: {
        config: {
          nvidiaApiKeys: [],
          openrouterApiKeys: [],
          groqApiKeys: [],
          llmMock: false,
          accessPasscode: '',
          rateLimitRunsPerHour: 20,
          maxPagesPerRun: 40,
          artifactsDir: './data/test-status',
          allowPrivateTargets: true,
        },
      },
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    cleanups.push(() => new Promise((r) => server.close(r)));

    const res = await fetch(`${baseUrl}/api/system/status`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.needsKeyWarning).toBe(true);
    expect(body.message).toContain('No LLM API keys');

    // Rate-limited waiting event test
    const events = [];
    const db = {
      query: vi.fn(async (sql, params = []) => {
        if (sql.includes('MAX(seq)')) return { rows: [{ max_seq: events.length }] };
        if (sql.includes('INSERT INTO agent_events')) {
          const row = { seq: params[1], type: params[2], role: params[3], payload: JSON.parse(params[4]) };
          events.push(row);
          return { rows: [row] };
        }
        return { rows: [] };
      }),
    };

    const keyPool = createKeyPool({ keysByProvider: { groq: ['gsk_dummy1234567890'] } });
    keyPool.markCooldown('groq', 'groq#1', 15_000);
    const llmConfig = {
      providers: { groq: { baseUrl: 'https://example.invalid/v1', keysEnv: 'GROQ_API_KEYS', rpmPerKey: 25 } },
      tiers: { fast: [{ provider: 'groq', model: 'test-fast' }] },
      roles: { explorer: 'fast' },
      temperature: {},
    };

    await expect(
      complete({
        runId: '77777777-7777-4777-8777-000000000002',
        role: 'explorer',
        user: 'test',
        mock: false,
        skipCache: true,
        keyPool,
        llmConfig,
        db,
        clientFactory: () => ({}),
      }),
    ).rejects.toMatchObject({ code: 'ALL_PROVIDERS_RATE_LIMITED' });

    const rateEvt = events.find((e) => e.type === 'status' && e.payload?.state === 'RATE_LIMITED');
    expect(rateEvt).toBeDefined();
    expect(rateEvt.payload.message).toContain('rate-limited');
  });

  it('waits out bounded rate-limit cooldowns, retries, aborts cleanly on AbortSignal, and hydrates reload state', async () => {
    let clockMs = 1_000_000;
    const now = () => clockMs;
    const keyPool = createKeyPool({
      keysByProvider: { groq: ['gsk_wait1234567890'] },
      now,
    });
    keyPool.markCooldown('groq', 'groq#1', 500);

    const llmConfig = {
      providers: { groq: { baseUrl: 'https://example.invalid/v1', keysEnv: 'GROQ_API_KEYS', rpmPerKey: 25 } },
      tiers: { fast: [{ provider: 'groq', model: 'test-fast' }] },
      roles: { explorer: 'fast' },
      temperature: {},
    };

    const runId = '77777777-7777-4777-8777-000000000009';
    const events = [];
    const runs = new Map([[runId, { id: runId, url: 'https://example.test', status: 'running', mode: 'full', config: {} }]]);
    const db = {
      query: vi.fn(async (sql, params = []) => {
        if (sql.includes('FROM runs WHERE id')) {
          const r = runs.get(params[0]);
          return { rows: r ? [r] : [] };
        }
        if (sql.includes('FROM specs WHERE run_id')) return { rows: [] };
        if (sql.includes('FROM artifacts WHERE run_id')) return { rows: [] };
        if (sql.includes('AS events')) return { rows: [{ events: events.length, findings: 0, test_cases: 0, llm_calls: 0, tokens: 0 }] };
        if (sql.includes('MAX(seq)')) return { rows: [{ max_seq: events.length }] };
        if (sql.includes('FROM agent_events')) return { rows: events.filter((e) => e.run_id === params[0]) };
        if (sql.includes('INSERT INTO agent_events')) {
          const row = { id: `ev-${events.length + 1}`, run_id: params[0], seq: params[1], ts: new Date(clockMs), type: params[2], role: params[3], payload: JSON.parse(params[4]) };
          events.push(row);
          return { rows: [row] };
        }
        return { rows: [] };
      }),
    };

    const sleeps = [];
    const res = await complete({
      runId,
      role: 'explorer',
      user: 'Retry after cooldown',
      schema: z.object({ ok: z.boolean() }),
      mock: false,
      skipCache: true,
      waitOnRateLimitMs: 1_000,
      now,
      sleep: async (ms) => {
        sleeps.push(ms);
        clockMs += ms;
      },
      keyPool,
      llmConfig,
      db,
      clientFactory: () => ({
        chat: {
          completions: {
            async create() {
              return {
                choices: [{ message: { content: '{"ok": true}' } }],
                usage: { prompt_tokens: 5, completion_tokens: 5 },
              };
            },
          },
        },
      }),
    });

    expect(res.data).toEqual({ ok: true });
    expect(sleeps).toEqual([500]);
    expect(events.some((e) => e.type === 'status' && e.payload?.state === 'RATE_LIMITED')).toBe(true);
    expect(events.some((e) => e.type === 'llm_call' && e.payload?.ok === true)).toBe(true);

    // AbortSignal cancels a pending rate-limit wait immediately (use a separate runId so events stay clean).
    keyPool.markCooldown('groq', 'groq#1', 500);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    await expect(
      complete({
        runId: '77777777-7777-4777-8777-000000000010',
        role: 'explorer',
        user: 'Abort wait',
        mock: false,
        skipCache: true,
        waitOnRateLimitMs: 1_000,
        signal: ac.signal,
        now,
        keyPool,
        llmConfig,
        db,
        clientFactory: () => ({}),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    // API reload hydration + SSE replay when RATE_LIMITED is the latest event vs cleared.
    const app = createApp({
      routeDeps: {
        db,
        config: {
          nvidiaApiKeys: ['nvapi-1'],
          openrouterApiKeys: [],
          groqApiKeys: [],
          llmMock: false,
          accessPasscode: '',
          rateLimitRunsPerHour: 20,
          maxPagesPerRun: 40,
          artifactsDir: './data/test-rate',
          allowPrivateTargets: true,
        },
      },
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    cleanups.push(() => new Promise((r) => server.close(r)));

    // After llm_call ok, rateLimit is cleared (null).
    const clearedRes = await fetch(`${baseUrl}/api/runs/${runId}`);
    expect(clearedRes.status).toBe(200);
    expect((await clearedRes.json()).rateLimit).toBeNull();

    // Push a fresh RATE_LIMITED event as latest -> GET /api/runs/:id exposes rateLimit.active = true & SSE delivers it.
    events.push({
      id: 'ev-tail',
      run_id: runId,
      seq: events.length + 1,
      ts: new Date(clockMs + 1000),
      type: 'status',
      role: 'explorer',
      payload: { state: 'RATE_LIMITED', message: 'Cooling down 10s', retryAfterMs: 10_000 },
    });

    const activeRes = await fetch(`${baseUrl}/api/runs/${runId}`);
    const activeBody = await activeRes.json();
    expect(activeBody.rateLimit).toMatchObject({ active: true, message: 'Cooling down 10s', retryAfterMs: 10_000 });

    const sseRes = await fetch(`${baseUrl}/api/runs/${runId}/events?since=${events.length - 1}`);
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body.getReader();
    const firstChunk = await reader.read();
    await reader.cancel();
    const sseText = new TextDecoder().decode(firstChunk.value);
    expect(sseText).toContain('"state":"RATE_LIMITED"');
  });
});
