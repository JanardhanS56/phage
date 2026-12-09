import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetBudget } from '../src/llm/budget.js';
import { resetMemoryCache } from '../src/llm/cache.js';
import { createKeyPool } from '../src/llm/keypool.js';
import { resetCircuitBreakers } from '../src/llm/router.js';
import { resetEventState } from '../src/orchestrator/events.js';
import { generatePlan } from '../src/planner/plan.js';
import { sanitizeTitleTextAssertions } from '../src/planner/postprocess.js';
import { validateTestCase, validateTestSuite } from '../src/planner/schema.js';

function createPlannerMockDb() {
  const specs = [];
  const testCases = [];
  const llmCalls = [];
  const events = [];

  return {
    specs,
    testCases,
    llmCalls,
    events,
    query: vi.fn(async (sql, params = []) => {
      if (sql.includes('INSERT INTO specs')) {
        const row = {
          id: `spec-${specs.length + 1}`,
          run_id: params[0],
          format: params[1],
          requirements: JSON.parse(params[4]),
        };
        specs.push(row);
        return { rows: [row] };
      }
      if (sql.includes('INSERT INTO test_cases')) {
        const row = {
          id: `tc-${testCases.length + 1}`,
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
        return { rows: [row] };
      }
      if (sql.includes('INSERT INTO llm_calls')) {
        const row = {
          id: `llm-${llmCalls.length + 1}`,
          run_id: params[0],
          role: params[1],
          skills: JSON.parse(params[13] || '[]'),
          request: JSON.parse(params[14] || '{}'),
        };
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

const sampleSiteMap = {
  pageCount: 2,
  pages: [
    { url: 'https://example.test/login', title: 'Login', requiresAuth: false },
    { url: 'https://example.test/dashboard', title: 'Dashboard - Cart', requiresAuth: true },
  ],
  forms: [
    {
      pageUrl: 'https://example.test/login',
      id: 'login-form',
      method: 'post',
      fields: [
        { name: 'email', type: 'email', label: 'Email', required: true },
        { name: 'password', type: 'password', label: 'Password', required: true },
      ],
    },
  ],
  authWalls: ['https://example.test/dashboard'],
  llmSummary: {
    summary: 'Login form protecting user dashboard and cart persistence.',
    keyFlows: ['Sign in via email and password'],
    authAreas: ['/dashboard'],
  },
};

describe('Phase 8 – Planner schema validation', () => {
  it('validates semantic locator TestCases and rejects ref, missing intent, missing assert, and unanchored steps', () => {
    const valid = validateTestCase({
      localId: 'T1',
      requirementId: 'R1',
      title: 'Submit login',
      category: 'auth',
      priority: 'high',
      steps: [
        { action: 'navigate', url: '/login', intent: 'Open login' },
        { action: 'fill', target: { by: 'label', value: 'Email' }, value: '{{cred.user.username}}', intent: 'Fill email' },
        { action: 'assert', kind: 'url', expect: '/dashboard', intent: 'Verify dashboard redirect' },
      ],
    });
    expect(valid.ok).toBe(true);
    expect(valid.data.id).toBe('T1');
    expect(valid.data.steps[2].expected).toBe('/dashboard');

    const coerced = validateTestCase({
      id: 'T-coerce',
      title: 'Coerces benign step shape quirks',
      category: 'functional',
      steps: [
        { action: 'navigate', target: { by: 'url', value: 'https://example.test/' }, intent: 'Open home' },
        { action: 'fill', target: { by: 'label', value: 'Query' }, expected: 'herbal', intent: 'Type query' },
        { action: 'assert', kind: 'url', target: {}, expected: 'example.test', intent: 'Check URL' },
      ],
    });
    expect(coerced.ok).toBe(true);
    expect(coerced.data.steps[0].url).toBe('https://example.test/');
    expect(coerced.data.steps[1].value).toBe('herbal');
    expect(coerced.data.steps[2].target).toBeUndefined();

    expect(
      validateTestCase({
        id: 'BadRef',
        title: 'Uses ref',
        category: 'functional',
        steps: [
          { action: 'navigate', url: '/', intent: 'Open home' },
          { action: 'click', ref: 'e1', intent: 'Click ref' },
          { action: 'assert', kind: 'url', expected: '/', intent: 'Check URL' },
        ],
      }).ok,
    ).toBe(false);

    expect(
      validateTestCase({
        id: 'NoAssert',
        title: 'Missing assert',
        category: 'functional',
        steps: [{ action: 'navigate', url: '/', intent: 'Open home' }],
      }).ok,
    ).toBe(false);

    expect(
      validateTestCase({
        id: 'NoStart',
        title: 'Missing navigate or preconditions.role',
        category: 'functional',
        steps: [
          { action: 'click', target: { by: 'role', value: 'button', name: 'Save' }, intent: 'Click save' },
          { action: 'assert', kind: 'visible', target: { by: 'text', value: 'Saved' }, intent: 'Assert saved' },
        ],
      }).ok,
    ).toBe(false);

    const suite = validateTestSuite({
      tests: [
        valid.data,
        { id: 'T-bad', requirementId: 'R2', title: 'No intent', category: 'functional', steps: [{ action: 'navigate', url: '/' }] },
      ],
      skipped: [{ requirementId: 'R3', reason: 'Admin panel not reachable' }],
    });
    expect(suite.ok).toBe(false);
    expect(suite.tests).toHaveLength(1);
    expect(suite.dropped).toHaveLength(1);
    expect(suite.dropped[0].id).toBe('T-bad');
    expect(suite.dropped[0].requirementId).toBe('R2');
  });
});

describe('Phase 8 – Planner generation, post-validation, and exploratory mode', () => {
  beforeEach(() => {
    resetBudget();
    resetMemoryCache();
    resetCircuitBreakers();
    resetEventState();
  });

  it('produces and stores a valid suite with relevant skills in LLM_MOCK=1 mode', async () => {
    const db = createPlannerMockDb();
    const res = await generatePlan({
      runId: '88888888-8888-4888-8888-000000000001',
      requirements: [
        { id: 'R1', text: 'Users must sign in with email and password to view cart.', source: 'spec', confidence: 0.9 },
        { id: 'R2', text: 'Users can export billing invoices.', source: 'spec', confidence: 0.9 },
      ],
      siteMap: sampleSiteMap,
      roles: ['user'],
      db,
      llmOptions: { mock: true },
    });

    expect(res.tests).toHaveLength(2);
    expect(res.tests[0].steps[1].value).toBe('{{cred.user.username}}');
    expect(db.testCases).toHaveLength(2);
    expect(db.testCases[0].origin).toBe('planner');
    expect(res.uncovered.map((u) => u.requirementId)).toEqual(['R2']);

    const skillNames = db.llmCalls[0].skills.map((s) => s.name);
    expect(skillNames).toEqual(
      expect.arrayContaining(['assertion-writing', 'form-testing', 'login-flow', 'negative-testing', 'persistence-testing']),
    );
    expect(skillNames).not.toContain('triage-guide');
    expect(db.events.some((e) => e.type === 'status' && e.payload.state === 'PLAN_READY')).toBe(true);
  });

  it('drops invalid and duplicate tests with logged warnings, enforces maxTests cap, and reconciles coverage', async () => {
    const db = createPlannerMockDb();
    const keyPool = createKeyPool({ keysByProvider: { nvidia: ['nvapi_test_key'] }, rpmByProvider: { nvidia: 50 } });

    const payload = {
      tests: [
        {
          id: 'T1',
          requirementId: 'R1',
          title: 'Login valid',
          category: 'auth',
          priority: 'high',
          steps: [
            { action: 'navigate', url: '/login', intent: 'Open login' },
            { action: 'assert', kind: 'url', expected: '/login', intent: 'Verify login page' },
          ],
        },
        {
          id: 'T1',
          requirementId: 'R1',
          title: 'Login valid duplicate steps',
          category: 'functional',
          priority: 'low',
          steps: [
            { action: 'navigate', url: '/login', intent: 'Different intent only' },
            { action: 'assert', kind: 'url', expected: '/login', intent: 'Verify login page' },
          ],
        },
        {
          id: 'T2',
          requirementId: 'R2',
          title: 'Invalid missing assert',
          category: 'negative',
          priority: 'high',
          steps: [{ action: 'navigate', url: '/settings', intent: 'Open settings' }],
        },
        {
          id: 'T3',
          requirementId: 'R3',
          title: 'Open settings page',
          category: 'navigation',
          priority: 'medium',
          steps: [
            { action: 'navigate', url: '/settings', intent: 'Open settings' },
            { action: 'assert', kind: 'url', expected: '/settings', intent: 'Verify settings URL' },
          ],
        },
        {
          id: 'T4',
          requirementId: 'R1',
          title: 'Extra low priority check',
          category: 'edge',
          priority: 'low',
          steps: [
            { action: 'navigate', url: '/help', intent: 'Open help' },
            { action: 'assert', kind: 'url', expected: '/help', intent: 'Verify help URL' },
          ],
        },
      ],
      skipped: [],
    };

    const clientFactory = () => ({
      chat: {
        completions: {
          create: async () => ({
            choices: [{ message: { content: JSON.stringify(payload) } }],
            usage: { prompt_tokens: 100, completion_tokens: 80 },
          }),
        },
      },
    });

    const res = await generatePlan({
      runId: '88888888-8888-4888-8888-000000000002',
      requirements: [
        { id: 'R1', text: 'Login works', source: 'spec', confidence: 0.9 },
        { id: 'R2', text: 'Settings negative check', source: 'spec', confidence: 0.9 },
        { id: 'R3', text: 'Settings navigation', source: 'spec', confidence: 0.9 },
      ],
      siteMap: sampleSiteMap,
      maxTests: 2,
      db,
      llmOptions: { mock: false, keyPool, clientFactory, skipCache: true },
    });

    expect(res.tests).toHaveLength(2);
    expect(res.tests.map((t) => t.requirementId)).toEqual(['R1', 'R3']);
    expect(res.dropped.map((d) => d.id)).toEqual(expect.arrayContaining(['T1', 'T2', 'T4']));
    expect(res.uncovered.find((u) => u.requirementId === 'R2')?.reason).toContain('dropped');
    const warnings = db.events.filter((e) => e.type === 'warning' && e.payload.kind === 'dropped_test');
    expect(warnings).toHaveLength(3);
  });

  it('infers requirements in exploratory_nospec mode when no requirements are provided', async () => {
    const db = createPlannerMockDb();
    const res = await generatePlan({
      runId: '88888888-8888-4888-8888-000000000003',
      requirements: [],
      mode: 'exploratory_nospec',
      siteMap: sampleSiteMap,
      roles: ['user'],
      db,
      llmOptions: { mock: true },
    });

    expect(res.inferredRequirements.length).toBeGreaterThanOrEqual(1);
    expect(res.inferredRequirements[0].source).toBe('inferred');
    expect(res.inferredRequirements[0].confidence).toBeLessThanOrEqual(0.7);
    expect(db.specs).toHaveLength(1);
    expect(db.specs[0].format).toBe('none');
    expect(db.events.some((e) => e.type === 'status' && e.payload.state === 'REQUIREMENTS_INFERRED')).toBe(true);
    expect(res.tests.length).toBeGreaterThanOrEqual(1);
  });

  it('sanitizes non-visible <title> text assertions while preserving visible body text assertions (Bug A)', async () => {
    const satvamSiteMap = {
      pageCount: 2,
      pages: [
        {
          url: 'https://satvam.vercel.app/',
          title: "Satvam — From India's Roots to Your Roots",
          ariaSnapshot: '- heading "SATVAM" [level=1]\n- link "Shop"',
        },
        {
          url: 'https://satvam.vercel.app/shop',
          title: "Satvam — From India's Roots to Your Roots",
          ariaSnapshot: '- heading "Shop Products" [level=1]',
        },
      ],
      forms: [],
      authWalls: [],
    };

    const sanitized = sanitizeTitleTextAssertions(
      [
        {
          id: 'T1',
          requirementId: 'R1',
          title: 'Home loads',
          category: 'functional',
          priority: 'high',
          steps: [
            { action: 'navigate', url: 'https://satvam.vercel.app/', intent: 'Open home' },
            { action: 'assert', kind: 'text', expected: "Satvam — From India's Roots to Your Roots", match: 'contains', intent: 'Check title' },
          ],
        },
        {
          id: 'T2',
          requirementId: 'R2',
          title: 'Shop loads with heading',
          category: 'navigation',
          priority: 'medium',
          steps: [
            { action: 'navigate', url: 'https://satvam.vercel.app/shop', intent: 'Open shop' },
            { action: 'assert', kind: 'text', expected: "Satvam — From India's Roots to Your Roots", match: 'contains', intent: 'Check title' },
            { action: 'assert', kind: 'visible', target: { by: 'role', value: 'heading', name: 'Shop Products' }, intent: 'Check heading' },
          ],
        },
        {
          id: 'T3',
          requirementId: 'R3',
          title: 'Home shows SATVAM heading text',
          category: 'functional',
          priority: 'medium',
          steps: [
            { action: 'navigate', url: 'https://satvam.vercel.app/', intent: 'Open home' },
            { action: 'assert', kind: 'text', expected: 'SATVAM', match: 'contains', intent: 'Check visible brand' },
          ],
        },
      ],
      satvamSiteMap,
    );

    expect(sanitized.rewrittenCount).toBe(2);
    expect(sanitized.tests[0].steps[1]).toMatchObject({ action: 'assert', kind: 'url', expected: 'satvam.vercel.app' });
    expect(sanitized.tests[1].steps).toHaveLength(2);
    expect(sanitized.tests[1].steps[1]).toMatchObject({ action: 'assert', kind: 'visible' });
    expect(sanitized.tests[2].steps[1]).toMatchObject({ action: 'assert', kind: 'text', expected: 'SATVAM' });

    const db = createPlannerMockDb();
    const keyPool = createKeyPool({ keysByProvider: { groq: ['gsk_test_bug_a'] }, rpmByProvider: { groq: 50 } });
    const clientFactory = () => ({
      chat: {
        completions: {
          create: async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    tests: [
                      {
                        id: 'T1',
                        requirementId: 'R1',
                        title: 'Verify Satvam page loads',
                        category: 'functional',
                        priority: 'high',
                        steps: [
                          { action: 'navigate', url: 'https://satvam.vercel.app/shop', intent: 'Open shop' },
                          { action: 'assert', kind: 'text', expected: "Satvam — From India's Roots to Your Roots", match: 'contains', intent: 'Check title' },
                        ],
                      },
                    ],
                    skipped: [],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 80, completion_tokens: 60 },
          }),
        },
      },
    });

    const plan = await generatePlan({
      runId: '88888888-8888-4888-8888-000000000004',
      requirements: [{ id: 'R1', text: 'Shop page loads', source: 'spec', confidence: 0.9 }],
      siteMap: satvamSiteMap,
      db,
      llmOptions: { mock: false, keyPool, clientFactory, skipCache: true },
    });

    expect(plan.promptVersion).toBe('4');
    expect(plan.tests[0].steps[1]).toMatchObject({ action: 'assert', kind: 'url', expected: '/shop' });
  });

  it('preserves ariaSnapshot, controls, and links through buildSiteMap into compactSiteMapForPlanner', async () => {
    const { buildSiteMap } = await import('../src/explorer/sitemap.js');
    const { compactSiteMapForPlanner } = await import('../src/planner/plan.js');
    const rawPages = [
      {
        url: 'https://spa.example.test/create',
        title: 'Create Portfolio',
        depth: 1,
        requiresAuth: false,
        ariaSnapshot: '- heading "Create Portfolio"\n- textbox "Full Name"\n- button "Publish"',
        controls: [
          { role: 'textbox', name: 'Full Name' },
          { role: 'button', name: 'Publish' },
        ],
        links: ['https://spa.example.test/preview'],
        forms: [{ id: null, method: 'spa', fields: [{ name: 'fullName', type: 'text', label: 'Full Name', required: true }] }],
      },
    ];
    const siteMap = await buildSiteMap(rawPages, { summarize: false });
    const compact = compactSiteMapForPlanner(siteMap);
    expect(compact.pages[0].ariaSnapshot).toContain('textbox "Full Name"');
    expect(compact.pages[0].controls).toEqual([
      { role: 'textbox', name: 'Full Name' },
      { role: 'button', name: 'Publish' },
    ]);
    expect(compact.pages[0].links).toEqual(['https://spa.example.test/preview']);
  });
});
