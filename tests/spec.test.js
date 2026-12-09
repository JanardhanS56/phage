import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetBudget } from '../src/llm/budget.js';
import { resetMemoryCache } from '../src/llm/cache.js';
import { resetCircuitBreakers } from '../src/llm/router.js';
import { resetEventState } from '../src/orchestrator/events.js';
import { resetRateLimiters } from '../src/security/ratelimit.js';
import { createApp } from '../src/server/index.js';
import { ingest, ingestAndSaveSpecs } from '../src/spec/ingest.js';
import { createKeyPool } from '../src/llm/keypool.js';
import { chunkSpecText } from '../src/spec/normalize.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SPEC_FIXTURES = path.join(__dirname, 'fixtures', 'spec');

function createSpecApiDb() {
  const runs = new Map();
  const specs = [];
  const events = [];
  let runSeq = 0;

  return {
    runs,
    specs,
    events,
    query: vi.fn(async (sql, params = []) => {
      if (sql.includes('INSERT INTO runs')) {
        runSeq += 1;
        const id = `55555555-5555-4555-8555-${String(runSeq).padStart(12, '0')}`;
        const row = {
          id,
          url: params[2],
          mode: params[3],
          status: 'queued',
          config: JSON.parse(params[8]),
        };
        runs.set(id, row);
        return { rows: [row] };
      }
      if (sql.includes('INSERT INTO specs')) {
        const row = {
          id: `spec-${specs.length + 1}`,
          run_id: params[0],
          format: params[1],
          filename: params[2],
          raw_text: params[3],
          requirements: JSON.parse(params[4]),
        };
        specs.push(row);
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

describe('Spec ingestion & normalization', () => {
  beforeEach(() => {
    resetBudget();
    resetMemoryCache();
    resetCircuitBreakers();
  });

  it('parses Gherkin .feature, Markdown .md, and user stories deterministically without an LLM', async () => {
    const gherkinRaw = await fs.readFile(path.join(SPEC_FIXTURES, 'cart.feature'), 'utf8');
    const gherkinRes = await ingest({
      files: [{ originalname: 'cart.feature', content: gherkinRaw }],
    });
    expect(gherkinRes.usedLlm).toBe(false);
    expect(gherkinRes.format).toBe('gherkin');
    expect(gherkinRes.requirements.map((r) => r.id)).toEqual(['R1', 'R2', 'R3']);
    expect(gherkinRes.requirements[1].text).toContain('SAVE10');
    expect(gherkinRes.requirements[2].text).toContain('20%');
    expect(gherkinRes.requirements[0].source).toBe('spec');

    const mdRaw = await fs.readFile(path.join(SPEC_FIXTURES, 'settings.md'), 'utf8');
    const mdRes = await ingest({
      files: [{ originalname: 'settings.md', content: mdRaw }],
    });
    expect(mdRes.usedLlm).toBe(false);
    expect(mdRes.format).toBe('md');
    expect(mdRes.requirements).toHaveLength(4);
    expect(mdRes.requirements[0].section).toBe('Account Settings > Profile');
    expect(mdRes.requirements[2].section).toBe('Account Settings > Security');

    const storiesRaw = await fs.readFile(path.join(SPEC_FIXTURES, 'stories.txt'), 'utf8');
    const storiesRes = await ingest({
      files: [{ originalname: 'stories.txt', content: storiesRaw }],
    });
    expect(storiesRes.usedLlm).toBe(false);
    expect(storiesRes.requirements).toHaveLength(3);
    expect(storiesRes.requirements[0].text).toContain('missing postal code');
    expect(storiesRes.requirements[2].text).toContain('guest user');
  });

  it('chunks unstructured pasted text to spec_normalizer under LLM_MOCK and handles no-spec mode', async () => {
    const longProse = `${'Customers must be able to filter search results by price and rating. '.repeat(30)}\n\n${'Orders over $50 qualify for free shipping automatically at checkout. '.repeat(30)}`;
    const chunks = chunkSpecText(longProse, 1000);
    expect(chunks.length).toBeGreaterThanOrEqual(2);

    const proseRes = await ingest(
      { text: 'Customers should be able to sign in with email and password to view their dashboard.' },
      { mock: true },
    );
    expect(proseRes.usedLlm).toBe(true);
    expect(proseRes.format).toBe('pasted');
    expect(proseRes.requirements[0].id).toBe('R1');
    expect(proseRes.requirements[0].source).toBe('spec');
    expect(proseRes.requirements[0].confidence).toBeGreaterThan(0);

    const emptyRes = await ingest({ text: '   ', files: [] });
    expect(emptyRes.mode).toBe('exploratory_nospec');
    expect(emptyRes.requirements).toEqual([]);
  });
});

describe('POST /api/runs spec ingestion integration', () => {
  const cleanups = [];

  afterEach(async () => {
    resetRateLimiters();
    resetEventState();
    while (cleanups.length) await cleanups.pop()();
  });

  it('ingests and stores requirements for every core format and sets exploratory_nospec when omitted', async () => {
    const db = createSpecApiDb();
    const app = createApp({
      routeDeps: {
        db,
        llmMock: true,
        config: {
          maxPagesPerRun: 40,
          artifactsDir: './data/test-spec',
          allowPrivateTargets: true,
          accessPasscode: '',
          rateLimitRunsPerHour: 20,
          llmMock: true,
        },
        assertTargetUrl: async (u) => new URL(u),
        enqueue: () => ({ activeCount: 1, queuedCount: 0 }),
        queueStatus: () => ({ activeCount: 0, queuedCount: 0 }),
      },
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    cleanups.push(() => new Promise((r) => server.close(r)));

    // 1. Pasted unstructured text (LLM_MOCK)
    const pastedRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://example.test',
        authorization_confirmed: true,
        spec_text: 'Users must be able to log into their account and see the dashboard.',
      }),
    });
    expect(pastedRes.status).toBe(201);
    const pastedBody = await pastedRes.json();
    expect(pastedBody.run.mode).toBe('full');
    expect(pastedBody.requirementsCount).toBe(1);

    // 2. Multipart upload with .feature, .md, and .txt (user stories)
    const gherkinRaw = await fs.readFile(path.join(SPEC_FIXTURES, 'cart.feature'), 'utf8');
    const mdRaw = await fs.readFile(path.join(SPEC_FIXTURES, 'settings.md'), 'utf8');
    const storiesRaw = await fs.readFile(path.join(SPEC_FIXTURES, 'stories.txt'), 'utf8');

    const form = new FormData();
    form.set('url', 'https://example.test');
    form.set('authorization_confirmed', 'true');
    form.append('specFiles', new Blob([gherkinRaw], { type: 'text/plain' }), 'cart.feature');
    form.append('specFiles', new Blob([mdRaw], { type: 'text/markdown' }), 'settings.md');
    form.append('specFiles', new Blob([storiesRaw], { type: 'text/plain' }), 'stories.txt');

    const filesRes = await fetch(`${baseUrl}/api/runs`, { method: 'POST', body: form });
    expect(filesRes.status).toBe(201);
    const filesBody = await filesRes.json();
    expect(filesBody.specs).toHaveLength(3);
    expect(filesBody.requirementsCount).toBe(10); // 3 gherkin + 4 md + 3 stories
    expect(filesBody.specs[1].requirements[0].id).toBe('R4');

    const specEvt = db.events.find(
      (e) => e.run_id === filesBody.run.id && e.payload?.state === 'SPEC_INGESTED',
    );
    expect(specEvt).toBeDefined();
    expect(specEvt.payload.requirementCount).toBe(10);

    // 3. No spec => exploratory_nospec
    const noSpecRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.test', authorization_confirmed: true }),
    });
    expect(noSpecRes.status).toBe(201);
    const noSpecBody = await noSpecRes.json();
    expect(noSpecBody.run.mode).toBe('exploratory_nospec');
    expect(noSpecBody.requirementsCount).toBe(0);

    // 4. Non-empty pasted text that yields 0 requirements skips inserting an empty specs row
    const keyPool = createKeyPool({ keysByProvider: { groq: ['gsk_empty_spec'] }, rpmByProvider: { groq: 20 } });
    const zeroReqRes = await ingestAndSaveSpecs(
      { runId: noSpecBody.run.id, mode: 'full', specText: 'just a short note without requirements' },
      {
        db,
        mock: false,
        keyPool,
        clientFactory: () => ({
          chat: {
            completions: {
              create: async () => ({
                choices: [{ message: { content: '{"requirements":[]}' } }],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              }),
            },
          },
        }),
      },
    );
    expect(zeroReqRes.mode).toBe('exploratory_nospec');
    expect(zeroReqRes.savedSpecs).toHaveLength(0);
    expect(db.specs.filter((s) => s.run_id === noSpecBody.run.id)).toHaveLength(0);
  });
});
