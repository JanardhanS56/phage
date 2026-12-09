import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { checkModels } from '../scripts/models-check.js';
import { BudgetExceeded, checkBudget, recordUsage, resetBudget } from '../src/llm/budget.js';
import { resetMemoryCache } from '../src/llm/cache.js';
import { parseAndValidateJson, stripJsonFences } from '../src/llm/json.js';
import { createKeyPool, parseRetryAfterMs } from '../src/llm/keypool.js';
import { complete, getCircuitBreakerStatus, resetCircuitBreakers } from '../src/llm/router.js';
import { loadSkills, resetSkillsCache, selectSkills } from '../src/llm/skills.js';
import { resetEventState, subscribe } from '../src/orchestrator/events.js';

function createMockDb() {
  const cache = new Map();
  const llmCalls = [];
  const events = [];
  return {
    cache,
    llmCalls,
    events,
    async query(sql, params = []) {
      if (sql.includes('UPDATE llm_cache')) {
        const row = cache.get(params[0]);
        if (!row) return { rows: [] };
        row.hits += 1;
        return { rows: [{ ...row }] };
      }
      if (sql.includes('INSERT INTO llm_cache')) {
        const row = { hash: params[0], response: JSON.parse(params[1]), hits: 0 };
        cache.set(params[0], row);
        return { rows: [{ ...row }] };
      }
      if (sql.includes('INSERT INTO llm_calls')) {
        const row = {
          id: `call-${llmCalls.length + 1}`,
          run_id: params[0],
          role: params[1],
          tier: params[2],
          provider: params[3],
          model: params[4],
          key_alias: params[5],
          prompt_tokens: params[6],
          completion_tokens: params[7],
          latency_ms: params[8],
          cache_hit: params[9],
          ok: params[10],
          error: params[11],
          prompt_version: params[12],
          skills: params[13] ? JSON.parse(params[13]) : null,
          request: params[14] ? JSON.parse(params[14]) : null,
          response: params[15] ? JSON.parse(params[15]) : null,
        };
        llmCalls.push(row);
        return { rows: [row] };
      }
      if (sql.includes('COALESCE(MAX(seq), 0)')) {
        return { rows: [{ max_seq: 0 }] };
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
    },
  };
}

const TEST_LLM_CONFIG = {
  providers: {
    groq: { baseUrl: 'https://groq.test/v1', keysEnv: 'GROQ_API_KEYS', rpmPerKey: 20 },
    nvidia: { baseUrl: 'https://nvidia.test/v1', keysEnv: 'NVIDIA_API_KEYS', rpmPerKey: 20 },
  },
  tiers: {
    fast: [
      { provider: 'groq', model: 'fast-groq-model' },
      { provider: 'nvidia', model: 'fast-nvidia-model' },
    ],
    smart: [{ provider: 'nvidia', model: 'smart-nvidia-model' }],
  },
  roles: {
    operator: 'fast',
    planner: 'smart',
  },
  escalation: { operatorToSmartAfterFailures: 2, invalidJsonEscalatesTier: true },
  temperature: { operator: 0.1, planner: 0.2 },
};

const SimpleSchema = z.object({ ok: z.boolean(), msg: z.string() });

describe('LLM keypool & JSON helpers', () => {
  it('rotates keys round-robin, cools down on 429 honoring Retry-After, and refills RPM tokens', () => {
    let clock = 1_000_000;
    const pool = createKeyPool({
      keysByProvider: { groq: ['gsk_secret_one', 'gsk_secret_two'] },
      rpmByProvider: { groq: 2 },
      now: () => clock,
    });

    const first = pool.acquireKey('groq');
    const second = pool.acquireKey('groq');
    expect(first.alias).toBe('groq#1');
    expect(second.alias).toBe('groq#2');
    // Key value is non-enumerable so JSON serialization never leaks it.
    expect(JSON.stringify(first)).not.toContain('gsk_secret_one');

    // Both keys had 2 tokens; mark groq#1 cooling down for 5s.
    const retryMs = parseRetryAfterMs({ headers: { 'retry-after': '5' } });
    expect(retryMs).toBe(5000);
    expect(parseRetryAfterMs({ message: 'Rate limit reached. Please try again in 5.775s.' })).toBe(5775);
    pool.markCooldown('groq', 'groq#1', retryMs);

    const third = pool.acquireKey('groq');
    expect(third.alias).toBe('groq#2');
    // groq#2 is now out of tokens and groq#1 is in cooldown.
    expect(pool.acquireKey('groq')).toBeNull();

    // Advance 30s -> 1 token refilled and cooldown expired.
    clock += 30_000;
    const afterWait = pool.acquireKey('groq');
    expect(afterWait.alias).toBe('groq#1');
  });

  it('strips markdown fences and validates Zod schemas', () => {
    const raw = 'Here you go:\n```json\n{"ok": true, "msg": "hi"}\n```';
    expect(stripJsonFences(raw)).toBe('{"ok": true, "msg": "hi"}');
    const okRes = parseAndValidateJson(raw, SimpleSchema);
    expect(okRes).toEqual({ ok: true, data: { ok: true, msg: 'hi' } });

    const badRes = parseAndValidateJson('{"ok": "nope"}', SimpleSchema);
    expect(badRes.ok).toBe(false);
    expect(badRes.stage).toBe('validate');
  });
});

describe('LLM skills loader', () => {
  beforeEach(() => resetSkillsCache());

  it('loads skills/*.md frontmatter and selects only context-relevant skills', () => {
    const all = loadSkills();
    expect(all.length).toBeGreaterThanOrEqual(7);

    const loginPlanner = selectSkills({
      role: 'planner',
      hasPasswordField: true,
      hasForm: true,
      requirements: ['User must see an error if password is invalid'],
    }).map((s) => s.name);

    expect(loginPlanner).toContain('assertion-writing');
    expect(loginPlanner).toContain('login-flow');
    expect(loginPlanner).toContain('form-testing');
    expect(loginPlanner).toContain('negative-testing');
    expect(loginPlanner).not.toContain('triage-guide');

    const triageOnly = selectSkills({ role: 'triage' }).map((s) => s.name);
    expect(triageOnly).toEqual(['triage-guide']);
  });
});

describe('LLM router', () => {
  beforeEach(() => {
    resetBudget();
    resetMemoryCache();
    resetCircuitBreakers();
    resetEventState();
  });

  it('rotates key on 429 and falls back cross-provider on errors', async () => {
    const db = createMockDb();
    const keyPool = createKeyPool({
      keysByProvider: {
        groq: ['gsk_test_1', 'gsk_test_2'],
        nvidia: ['nvapi_test_1'],
      },
      rpmByProvider: { groq: 10, nvidia: 10 },
    });

    const attempts = [];
    const clientFactory = (provider, apiKey) => ({
      chat: {
        completions: {
          async create({ model }) {
            attempts.push({ provider, apiKey, model });
            if (provider === 'groq' && apiKey === 'gsk_test_1') {
              const err = new Error('Rate limit gsk_test_1');
              err.status = 429;
              err.headers = { 'retry-after': '10' };
              throw err;
            }
            if (provider === 'groq' && apiKey === 'gsk_test_2') {
              const err = new Error('Upstream 503');
              err.status = 503;
              throw err;
            }
            return {
              choices: [{ message: { content: '{"ok": true, "msg": "fallback-ok"}' } }],
              usage: { prompt_tokens: 12, completion_tokens: 8 },
            };
          },
        },
      },
    });

    const runId = '00000000-0000-4000-8000-000000000001';
    const seenEvents = [];
    const unsub = subscribe(runId, (ev) => seenEvents.push(ev));

    const res = await complete({
      runId,
      role: 'operator',
      user: 'Click submit',
      schema: SimpleSchema,
      llmConfig: TEST_LLM_CONFIG,
      keyPool,
      clientFactory,
      db,
      mock: false,
      faultRate: 0,
    });
    unsub();

    expect(res.data).toEqual({ ok: true, msg: 'fallback-ok' });
    expect(res.provider).toBe('nvidia');
    expect(res.keyAlias).toBe('nvidia#1');
    expect(attempts.map((a) => `${a.provider}:${a.apiKey}`)).toEqual([
      'groq:gsk_test_1',
      'groq:gsk_test_2',
      'nvidia:nvapi_test_1',
    ]);
    // Secret keys are redacted from llm_calls and events; only key_alias is stored.
    const serialized = JSON.stringify({ calls: db.llmCalls, events: seenEvents });
    expect(serialized).not.toContain('gsk_test_1');
    expect(serialized).not.toContain('gsk_test_2');
    expect(serialized).not.toContain('nvapi_test_1');
    expect(seenEvents.some((e) => e.type === 'llm_call' && e.payload.ok === true)).toBe(true);
  });

  it('repairs invalid JSON on retry and escalates to smart tier when repair fails', async () => {
    const db = createMockDb();
    const keyPool = createKeyPool({
      keysByProvider: { groq: ['gsk_1'], nvidia: ['nvapi_1'] },
      rpmByProvider: { groq: 10, nvidia: 10 },
    });

    let groqCalls = 0;
    const repairClientFactory = (provider) => ({
      chat: {
        completions: {
          async create() {
            if (provider === 'groq') {
              groqCalls += 1;
              return {
                choices: [
                  {
                    message: {
                      content:
                        groqCalls === 1
                          ? '{"ok": "not-bool"}'
                          : '{"ok": true, "msg": "repaired"}',
                    },
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              };
            }
            throw new Error('Should not fall back when repair succeeds');
          },
        },
      },
    });

    const repaired = await complete({
      role: 'operator',
      user: 'Return status',
      schema: SimpleSchema,
      llmConfig: {
        ...TEST_LLM_CONFIG,
        tiers: { fast: [{ provider: 'groq', model: 'm1' }], smart: TEST_LLM_CONFIG.tiers.smart },
      },
      keyPool,
      clientFactory: repairClientFactory,
      db,
      mock: false,
      skipCache: true,
      faultRate: 0,
    });
    expect(repaired.data).toEqual({ ok: true, msg: 'repaired' });
    expect(groqCalls).toBe(2);

    // Now test escalation when fast tier fails both initial + repair JSON.
    const seenModels = [];
    const escalateClientFactory = (provider, _key) => ({
      chat: {
        completions: {
          async create({ model }) {
            seenModels.push(`${provider}/${model}`);
            if (provider === 'groq') {
              return {
                choices: [{ message: { content: 'not json at all' } }],
                usage: { prompt_tokens: 5, completion_tokens: 5 },
              };
            }
            return {
              choices: [{ message: { content: '{"ok": true, "msg": "escalated"}' } }],
              usage: { prompt_tokens: 15, completion_tokens: 10 },
            };
          },
        },
      },
    });

    const escalated = await complete({
      role: 'operator',
      user: 'Escalate me',
      schema: SimpleSchema,
      llmConfig: {
        ...TEST_LLM_CONFIG,
        tiers: { fast: [{ provider: 'groq', model: 'm1' }], smart: TEST_LLM_CONFIG.tiers.smart },
      },
      keyPool,
      clientFactory: escalateClientFactory,
      db,
      mock: false,
      skipCache: true,
      faultRate: 0,
    });
    expect(escalated.tier).toBe('smart');
    expect(escalated.data).toEqual({ ok: true, msg: 'escalated' });
    expect(seenModels).toEqual(['groq/m1', 'groq/m1', 'nvidia/smart-nvidia-model']);
  });

  it('hits llm_cache on identical prompts and enforces per-run BudgetExceeded', async () => {
    const db = createMockDb();
    const keyPool = createKeyPool({
      keysByProvider: { groq: ['gsk_cache'] },
      rpmByProvider: { groq: 10 },
    });

    let providerCalls = 0;
    const clientFactory = () => ({
      chat: {
        completions: {
          async create() {
            providerCalls += 1;
            return {
              choices: [{ message: { content: '{"ok": true, "msg": "fresh"}' } }],
              usage: { prompt_tokens: 60, completion_tokens: 40 },
            };
          },
        },
      },
    });

    const runId = '00000000-0000-4000-8000-000000000002';
    const first = await complete({
      runId,
      role: 'operator',
      user: 'Same prompt',
      schema: SimpleSchema,
      llmConfig: {
        ...TEST_LLM_CONFIG,
        tiers: { fast: [{ provider: 'groq', model: 'm1' }], smart: [] },
      },
      keyPool,
      clientFactory,
      db,
      mock: false,
      faultRate: 0,
      budgetLimits: { maxCalls: 2, maxTokens: 150 },
    });
    expect(first.cached).toBe(false);
    expect(providerCalls).toBe(1);

    const second = await complete({
      runId,
      role: 'operator',
      user: 'Same prompt',
      schema: SimpleSchema,
      llmConfig: {
        ...TEST_LLM_CONFIG,
        tiers: { fast: [{ provider: 'groq', model: 'm1' }], smart: [] },
      },
      keyPool,
      clientFactory,
      db,
      mock: false,
      faultRate: 0,
      budgetLimits: { maxCalls: 2, maxTokens: 150 },
    });
    expect(second.cached).toBe(true);
    expect(providerCalls).toBe(1);

    // Exhaust remaining token budget via a new uncached prompt.
    await expect(
      complete({
        runId,
        role: 'operator',
        user: 'Another prompt after exceeding tokens',
        schema: SimpleSchema,
        llmConfig: {
          ...TEST_LLM_CONFIG,
          tiers: { fast: [{ provider: 'groq', model: 'm1' }], smart: [] },
        },
        keyPool,
        clientFactory,
        db,
        mock: false,
        faultRate: 0,
        budgetLimits: { maxCalls: 1, maxTokens: 100 },
      }),
    ).rejects.toBeInstanceOf(BudgetExceeded);

    // Direct budget helper check
    recordUsage('b-run', { promptTokens: 10, completionTokens: 5 });
    expect(() => checkBudget('b-run', { maxCalls: 1, maxTokens: 100 })).toThrow(BudgetExceeded);
  });

  it('returns offline fixtures in LLM_MOCK=1 mode for every role', async () => {
    const db = createMockDb();
    const res = await complete({
      runId: '00000000-0000-4000-8000-000000000003',
      role: 'planner',
      user: 'Generate tests',
      skills: { hasForm: true, hasPasswordField: true },
      db,
      mock: true,
    });
    expect(res.mock).toBe(true);
    expect(res.provider).toBe('mock');
    expect(Array.isArray(res.data.tests)).toBe(true);
    expect(db.llmCalls[0].skills.map((s) => s.name)).toEqual(
      expect.arrayContaining(['assertion-writing', 'form-testing', 'login-flow']),
    );
  });

  it('opens provider circuit breaker and recovers from LLM_FAULT_RATE fault injection', async () => {
    const db = createMockDb();
    const keyPool = createKeyPool({
      keysByProvider: { groq: ['gsk_fault'], nvidia: ['nvapi_ok'] },
      rpmByProvider: { groq: 20, nvidia: 20 },
    });

    // Inject a 503 fault on first call (groq: random 0.0 < 0.5 triggers fault, 0.9 >= 0.5 chooses 503), then allow nvidia to succeed.
    const seq = [0.0, 0.9, 0.99];
    let idx = 0;
    const random = () => seq[idx++] ?? 0.99;

    let groqAttempts = 0;
    const clientFactory = (provider) => ({
      chat: {
        completions: {
          async create() {
            if (provider === 'groq') {
              groqAttempts += 1;
              const err = new Error('Bad gateway');
              err.status = 502;
              throw err;
            }
            return {
              choices: [{ message: { content: '{"ok": true, "msg": "survived"}' } }],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            };
          },
        },
      },
    });

    const faultRes = await complete({
      role: 'operator',
      user: 'Fault test',
      schema: SimpleSchema,
      llmConfig: TEST_LLM_CONFIG,
      keyPool,
      clientFactory,
      db,
      mock: false,
      skipCache: true,
      faultRate: 0.5,
      random,
    });
    expect(faultRes.data).toEqual({ ok: true, msg: 'survived' });
    expect(faultRes.provider).toBe('nvidia');
    expect(groqAttempts).toBe(0);

    // Trigger 3 consecutive 502 failures on groq to open its circuit breaker.
    for (let i = 0; i < 3; i += 1) {
      await complete({
        role: 'operator',
        user: `Breaker trip ${i}`,
        schema: SimpleSchema,
        llmConfig: TEST_LLM_CONFIG,
        keyPool,
        clientFactory,
        db,
        mock: false,
        skipCache: true,
        faultRate: 0,
      });
    }
    const status = getCircuitBreakerStatus();
    expect(status.groq.open).toBe(true);
    expect(groqAttempts).toBe(2);

    // Subsequent call skips groq while circuit is open.
    await complete({
      role: 'operator',
      user: 'Skipped groq',
      schema: SimpleSchema,
      llmConfig: TEST_LLM_CONFIG,
      keyPool,
      clientFactory,
      db,
      mock: false,
      skipCache: true,
      faultRate: 0,
    });
    expect(groqAttempts).toBe(2);
  });

  it('models:check reports available and missing models without ever printing keys', async () => {
    const lines = [];
    const report = await checkModels({
      cfg: {
        nvidiaApiKeys: ['nvapi_top_secret_123'],
        openrouterApiKeys: [],
        groqApiKeys: ['gsk_top_secret_456'],
      },
      llmCfg: TEST_LLM_CONFIG,
      listModelsFn: async (provider) =>
        provider === 'nvidia' ? ['fast-nvidia-model', 'smart-nvidia-model'] : ['other-model'],
      out: (line) => lines.push(line),
    });

    expect(report.nvidia.checks.every((c) => c.status === 'AVAILABLE')).toBe(true);
    expect(report.groq.checks[0].status).toBe('MISSING');
    const output = lines.join('\n');
    expect(output).not.toContain('nvapi_top_secret_123');
    expect(output).not.toContain('gsk_top_secret_456');
  });

  it('forwards tier timeoutMs from llmConfig and AbortSignal to provider calls', async () => {
    const db = createMockDb();
    const keyPool = createKeyPool({
      keysByProvider: { groq: ['gsk_timeout_test'] },
      rpmByProvider: { groq: 10 },
    });
    const controller = new AbortController();
    const observed = [];
    const clientFactory = (provider, _key, opts) => ({
      chat: {
        completions: {
          async create(_params, reqOpts) {
            observed.push({ provider, timeoutMs: opts?.timeoutMs, hasSignal: Boolean(reqOpts?.signal) });
            return {
              choices: [{ message: { content: '{"ok": true, "msg": "fast"}' } }],
              usage: { prompt_tokens: 5, completion_tokens: 5 },
            };
          },
        },
      },
    });

    const res = await complete({
      role: 'operator',
      user: 'Check timeout',
      schema: SimpleSchema,
      llmConfig: {
        ...TEST_LLM_CONFIG,
        timeouts: { fast: 12_345, smart: 23_456 },
      },
      keyPool,
      clientFactory,
      signal: controller.signal,
      db,
      mock: false,
      skipCache: true,
      faultRate: 0,
    });

    expect(res.data).toEqual({ ok: true, msg: 'fast' });
    expect(observed).toEqual([{ provider: 'groq', timeoutMs: 12_345, hasSignal: true }]);
  });

  it('retries without response_format when provider returns 400 Failed to validate/generate JSON', async () => {
    const db = createMockDb();
    const keyPool = createKeyPool({
      keysByProvider: { groq: ['gsk_json_fallback'] },
      rpmByProvider: { groq: 10 },
    });
    const seenResponseFormats = [];
    const clientFactory = () => ({
      chat: {
        completions: {
          async create(params) {
            seenResponseFormats.push(Boolean(params.response_format));
            if (params.response_format) {
              const err = new Error('400 Failed to generate JSON. Please adjust your prompt.');
              err.status = 400;
              throw err;
            }
            return {
              choices: [{ message: { content: '```json\n{"ok": true, "msg": "recovered"}\n```' } }],
              usage: { prompt_tokens: 10, completion_tokens: 10 },
            };
          },
        },
      },
    });

    const res = await complete({
      role: 'operator',
      user: 'Retry json_validate_failed',
      schema: SimpleSchema,
      llmConfig: TEST_LLM_CONFIG,
      keyPool,
      clientFactory,
      db,
      mock: false,
      skipCache: true,
      faultRate: 0,
    });

    expect(seenResponseFormats).toEqual([true, false]);
    expect(res.data).toEqual({ ok: true, msg: 'recovered' });
  });
});
