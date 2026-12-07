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
import { ingest } from '../src/spec/ingest.js';
import { parseImageMockup } from '../src/spec/parsers/image.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SPEC_FIXTURES = path.join(__dirname, 'fixtures', 'spec');

function createMockDb() {
  const runs = new Map();
  const specs = [];
  const events = [];
  const llmCalls = [];
  let runSeq = 0;

  return {
    runs,
    specs,
    events,
    llmCalls,
    query: vi.fn(async (sql, params = []) => {
      if (sql.includes('INSERT INTO runs')) {
        runSeq += 1;
        const id = `66666666-6666-4666-8666-${String(runSeq).padStart(12, '0')}`;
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
      if (sql.includes('INSERT INTO llm_calls')) {
        const row = { id: llmCalls.length + 1, run_id: params[0], role: params[1], provider: params[3] };
        llmCalls.push(row);
        return { rows: [row] };
      }
      return { rows: [] };
    }),
  };
}

describe('Phase 13 – Extra spec format parsers', () => {
  beforeEach(() => {
    resetBudget();
    resetMemoryCache();
    resetCircuitBreakers();
  });

  it('parses .pdf, .docx, OpenAPI .yaml/.json, .csv, and .xlsx deterministically', async () => {
    const pdfBuf = await fs.readFile(path.join(SPEC_FIXTURES, 'requirements.pdf'));
    const pdfRes = await ingest({
      files: [{ originalname: 'requirements.pdf', buffer: pdfBuf, mimetype: 'application/pdf' }],
    });
    expect(pdfRes.usedLlm).toBe(false);
    expect(pdfRes.format).toBe('pdf');
    expect(pdfRes.requirements).toHaveLength(2);
    expect(pdfRes.requirements[0].section).toBe('Billing Rules');
    expect(pdfRes.requirements[0].text).toContain('PDF invoices');

    const docxBuf = await fs.readFile(path.join(SPEC_FIXTURES, 'requirements.docx'));
    const docxRes = await ingest({
      files: [{ originalname: 'requirements.docx', buffer: docxBuf }],
    });
    expect(docxRes.usedLlm).toBe(false);
    expect(docxRes.format).toBe('docx');
    expect(docxRes.requirements).toHaveLength(2);
    expect(docxRes.requirements[0].section).toBe('Checkout Requirements');
    expect(docxRes.requirements[1].text).toContain('inline validation error');

    const yamlRaw = await fs.readFile(path.join(SPEC_FIXTURES, 'openapi.yaml'), 'utf8');
    const yamlRes = await ingest({
      files: [{ originalname: 'openapi.yaml', content: yamlRaw }],
    });
    expect(yamlRes.usedLlm).toBe(false);
    expect(yamlRes.format).toBe('openapi');
    expect(yamlRes.requirements).toHaveLength(2);
    expect(yamlRes.requirements[0].text).toContain('POST /api/auth/login');
    expect(yamlRes.requirements[0].text).toContain('email*, password*');
    expect(yamlRes.requirements[1].text).toContain('requires authentication');

    const jsonRaw = await fs.readFile(path.join(SPEC_FIXTURES, 'openapi.json'), 'utf8');
    const jsonRes = await ingest({
      files: [{ originalname: 'openapi.json', content: jsonRaw }],
    });
    expect(jsonRes.usedLlm).toBe(false);
    expect(jsonRes.format).toBe('openapi');
    expect(jsonRes.requirements).toHaveLength(1);
    expect(jsonRes.requirements[0].text).toContain('PATCH /api/profile');

    const csvRaw = await fs.readFile(path.join(SPEC_FIXTURES, 'test-cases.csv'), 'utf8');
    const csvRes = await ingest({
      files: [{ originalname: 'test-cases.csv', content: csvRaw }],
    });
    expect(csvRes.usedLlm).toBe(false);
    expect(csvRes.format).toBe('csv');
    expect(csvRes.requirements).toHaveLength(3);
    expect(csvRes.requirements[0].section).toBe('Auth');
    expect(csvRes.requirements[1].text).toContain('[TC-2]');
    expect(csvRes.requirements[1].text).toContain('SAVE10');

    const xlsxBuf = await fs.readFile(path.join(SPEC_FIXTURES, 'test-cases.xlsx'));
    const xlsxRes = await ingest({
      files: [{ originalname: 'test-cases.xlsx', buffer: xlsxBuf }],
    });
    expect(xlsxRes.usedLlm).toBe(false);
    expect(xlsxRes.format).toBe('xlsx');
    expect(xlsxRes.requirements).toHaveLength(2);
    expect(xlsxRes.requirements[0].section).toBe('Login');
    expect(xlsxRes.requirements[1].section).toBe('Search');
    expect(xlsxRes.requirements[1].text).toContain('[XL-2]');
  });

  it('extracts mockup image requirements via vision_judge under LLM_MOCK and sends multimodal images via router', async () => {
    const pngBuf = await fs.readFile(path.join(SPEC_FIXTURES, 'login-mockup.png'));
    const mockRes = await ingest(
      {
        files: [{ originalname: 'login-mockup.png', buffer: pngBuf, mimetype: 'image/png' }],
      },
      { mock: true },
    );
    expect(mockRes.usedLlm).toBe(true);
    expect(mockRes.format).toBe('image');
    expect(mockRes.requirements.length).toBeGreaterThanOrEqual(2);
    expect(mockRes.requirements[0].id).toBe('R1');
    expect(mockRes.rawText).toContain('[Mockup image: login-mockup.png]');

    // Verify multimodal image_url payload when calling router without mock
    let capturedMessages = null;
    const fakeKeyPool = {
      getKeyCount: () => 1,
      acquireKey: () => ({ key: 'test-key-1234', alias: 'nvidia#1' }),
      getAllKeyValues: () => ['test-key-1234'],
    };
    const fakeClientFactory = () => ({
      chat: {
        completions: {
          create: async ({ messages }) => {
            capturedMessages = messages;
            return {
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      summary: 'Checkout wireframe',
                      requirements: [{ text: 'Display Pay Now button', section: 'Checkout', confidence: 0.88 }],
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 120, completion_tokens: 30 },
            };
          },
        },
      },
    });
    const fakeLlmCfg = {
      providers: { nvidia: { baseUrl: 'https://example.invalid/v1', keysEnv: 'NVIDIA_API_KEYS', rpmPerKey: 30 } },
      tiers: { vision: [{ provider: 'nvidia', model: 'vision-test-model' }] },
      roles: { vision_judge: 'vision' },
      temperature: {},
    };

    const liveShape = await parseImageMockup(
      { filename: 'wireframe.png', buffer: pngBuf, mimetype: 'image/png' },
      { mock: false, clientFactory: fakeClientFactory, keyPool: fakeKeyPool, llmConfig: fakeLlmCfg },
    );
    expect(liveShape.requirements[0].text).toBe('Display Pay Now button');
    const userMsg = capturedMessages.find((m) => m.role === 'user');
    expect(Array.isArray(userMsg.content)).toBe(true);
    expect(userMsg.content.some((part) => part.type === 'image_url' && part.image_url.url.startsWith('data:image/png;base64,'))).toBe(true);
  });
});

describe('Phase 13 – POST /api/runs multipart upload with extra formats', () => {
  const cleanups = [];

  afterEach(async () => {
    resetRateLimiters();
    resetEventState();
    while (cleanups.length) await cleanups.pop()();
  });

  it('ingests uploaded pdf, docx, openapi yaml, csv, xlsx, and image mockup specs via POST /api/runs', async () => {
    const db = createMockDb();
    const app = createApp({
      routeDeps: {
        db,
        llmMock: true,
        config: {
          maxPagesPerRun: 40,
          artifactsDir: './data/test-spec-extra',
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

    const [pdfBuf, docxBuf, yamlRaw, csvRaw, xlsxBuf, pngBuf] = await Promise.all([
      fs.readFile(path.join(SPEC_FIXTURES, 'requirements.pdf')),
      fs.readFile(path.join(SPEC_FIXTURES, 'requirements.docx')),
      fs.readFile(path.join(SPEC_FIXTURES, 'openapi.yaml'), 'utf8'),
      fs.readFile(path.join(SPEC_FIXTURES, 'test-cases.csv'), 'utf8'),
      fs.readFile(path.join(SPEC_FIXTURES, 'test-cases.xlsx')),
      fs.readFile(path.join(SPEC_FIXTURES, 'login-mockup.png')),
    ]);

    const form = new FormData();
    form.set('url', 'https://example.test');
    form.set('authorization_confirmed', 'true');
    form.append('specFiles', new Blob([pdfBuf], { type: 'application/pdf' }), 'requirements.pdf');
    form.append(
      'specFiles',
      new Blob([docxBuf], {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }),
      'requirements.docx',
    );
    form.append('specFiles', new Blob([yamlRaw], { type: 'application/yaml' }), 'openapi.yaml');
    form.append('specFiles', new Blob([csvRaw], { type: 'text/csv' }), 'test-cases.csv');
    form.append(
      'specFiles',
      new Blob([xlsxBuf], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
      'test-cases.xlsx',
    );
    form.append('specFiles', new Blob([pngBuf], { type: 'image/png' }), 'login-mockup.png');

    const res = await fetch(`${baseUrl}/api/runs`, { method: 'POST', body: form });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.specs).toHaveLength(6);
    // 2 pdf + 2 docx + 2 openapi + 3 csv + 2 xlsx + 2 image = 13
    expect(body.requirementsCount).toBe(13);

    const specEvt = db.events.find(
      (e) => e.run_id === body.run.id && e.payload?.state === 'SPEC_INGESTED',
    );
    expect(specEvt).toBeDefined();
    expect(specEvt.payload.formats).toEqual(['pdf', 'docx', 'openapi', 'csv', 'xlsx', 'image']);
  });
});
