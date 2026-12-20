import http from 'node:http';
import AxeBuilder from '@axe-core/playwright';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetEventState } from '../src/orchestrator/events.js';
import { resetRateLimiters } from '../src/security/ratelimit.js';
import { createApp } from '../src/server/index.js';
import { resetSseState } from '../src/server/sse.js';

function createFrontendMockDb(runId, runningRunId = 'f0000000-0000-4000-8000-000000000003') {
  const now = Date.now();
  const runs = [
    {
      id: runId,
      url: 'https://example.test/shop',
      mode: 'full',
      status: 'done',
      replay_of: null,
      created_at: new Date(now - 60_000).toISOString(),
      started_at: new Date(now - 50_000).toISOString(),
      finished_at: new Date(now - 20_000).toISOString(),
      summary: { pagesVisited: 2, total: 2, passed: 1, failed: 1 },
      config: { maxPages: 10 },
    },
    {
      id: 'f0000000-0000-4000-8000-000000000002',
      url: 'https://alpha.test/docs',
      mode: 'passive',
      status: 'failed',
      replay_of: null,
      created_at: new Date(now - 120_000).toISOString(),
      started_at: new Date(now - 110_000).toISOString(),
      finished_at: new Date(now - 90_000).toISOString(),
      summary: { pagesVisited: 1, total: 0, passed: 0, failed: 0, error: 'Blocked by target' },
      config: { maxPages: 5 },
    },
    {
      id: runningRunId,
      url: 'https://live.example.test',
      mode: 'full',
      status: 'running',
      replay_of: null,
      created_at: new Date(now - 10_000).toISOString(),
      started_at: new Date(now - 8_000).toISOString(),
      finished_at: null,
      summary: null,
      config: { maxPages: 10 },
    },
  ];
  const events = [
    {
      id: 'ev-1',
      run_id: runId,
      seq: 1,
      ts: new Date(now - 50_000).toISOString(),
      type: 'status',
      role: 'orchestrator',
      payload: { state: 'INTAKE', message: 'Run queued' },
    },
    {
      id: 'ev-2',
      run_id: runId,
      seq: 2,
      ts: new Date(now - 45_000).toISOString(),
      type: 'status',
      role: 'explorer',
      payload: { state: 'EXPLORE', message: 'Crawling site' },
    },
  ];
  const findings = [
    {
      id: 'ff000000-0000-4000-8000-000000000001',
      run_id: runId,
      test_result_id: 'tr-1',
      kind: 'functional',
      detector: 'triage',
      severity: 'major',
      title: 'Checkout button failed on submit',
      explanation: 'Server returned HTTP 500.',
      requirement_id: 'R1',
      page_url: 'https://example.test/shop',
      confidence: 0.9,
      verdict_model: 'mock',
      human_label: null,
      human_note: null,
      labeled_at: null,
    },
    {
      id: 'ff000000-0000-4000-8000-000000000002',
      run_id: runId,
      test_result_id: null,
      kind: 'passive',
      detector: 'axe',
      severity: 'minor',
      title: 'Missing alt text on hero image',
      explanation: 'img element lacks alt attribute.',
      requirement_id: null,
      page_url: 'https://example.test/shop',
      confidence: 1,
      verdict_model: null,
      human_label: null,
      human_note: null,
      labeled_at: null,
    },
  ];
  const testCases = [
    {
      id: 'tc-1',
      run_id: runId,
      local_id: 'T1',
      requirement_id: 'R1',
      title: 'Submit checkout form',
      category: 'functional',
      priority: 'high',
      origin: 'planner',
      steps: [],
    },
  ];
  const testResults = [
    {
      id: 'tr-1',
      test_case_id: 'tc-1',
      attempt: 1,
      status: 'fail',
      duration_ms: 320,
      failed_step: 1,
      error: 'HTTP 500 on POST /checkout',
      heals: 0,
    },
  ];
  const llmCalls = [
    {
      id: 'llm-1',
      run_id: runId,
      role: 'planner',
      tier: 'smart',
      provider: 'nvidia',
      model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      key_alias: 'nvidia#1',
      prompt_tokens: 300,
      completion_tokens: 120,
      latency_ms: 420,
      cache_hit: false,
      ok: true,
      error: null,
      created_at: new Date(now - 35_000).toISOString(),
    },
  ];

  return {
    query: vi.fn(async (sql, params = []) => {
      if (sql.includes('FROM runs ORDER BY')) return { rows: runs };
      if (sql.includes('FROM runs WHERE id')) {
        const r = runs.find((x) => x.id === params[0]);
        return { rows: r ? [r] : [] };
      }
      if (sql.startsWith('UPDATE runs SET')) {
        const id = params[params.length - 1];
        const r = runs.find((x) => x.id === id);
        if (!r) return { rows: [] };
        const m = sql.match(/status = \$(\d+)/);
        if (m) r.status = params[Number(m[1]) - 1];
        return { rows: [r] };
      }
      if (sql.includes('FROM runs ')) return { rows: runs };
      if (sql.includes('FROM specs WHERE run_id')) {
        return {
          rows: [
            {
              id: 'sp-1',
              run_id: runId,
              format: 'md',
              requirements: [{ id: 'R1', text: 'Checkout works', source: 'spec', confidence: 0.9 }],
            },
          ],
        };
      }
      if (sql.includes('FROM test_cases WHERE run_id')) return { rows: testCases };
      if (sql.includes('FROM test_results tr')) {
        return {
          rows: testResults.map((tr) => ({
            ...tr,
            local_id: 'T1',
            requirement_id: 'R1',
            test_title: 'Submit checkout form',
            category: 'functional',
            priority: 'high',
          })),
        };
      }
      if (sql.includes('FROM findings WHERE run_id')) return { rows: findings };
      if (sql.includes('FROM site_pages WHERE run_id')) return { rows: [{ url: 'https://example.test/shop' }] };
      if (sql.includes('FROM artifacts WHERE run_id')) return { rows: [] };
      if (sql.includes('FROM agent_events WHERE type IN')) return { rows: [] };
      if (sql.includes('FROM agent_events')) return { rows: events.filter((e) => e.run_id === params[0]) };
      if (sql.includes('MAX(seq)')) return { rows: [{ max_seq: events.length }] };
      if (sql.includes('INSERT INTO agent_events')) {
        const row = {
          id: `ev-${events.length + 1}`,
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
      if (sql.includes('FROM llm_calls')) return { rows: llmCalls };
      if (sql.includes('AS events')) {
        return { rows: [{ events: events.length, findings: findings.length, test_cases: 1, llm_calls: 1, tokens: 420 }] };
      }
      return { rows: [] };
    }),
  };
}

async function startServer(app, cleanups) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  );
  return `http://127.0.0.1:${server.address().port}`;
}

async function setupFrontendHarness(cleanups) {
  const runId = 'f0000000-0000-4000-8000-000000000001';
  const runningRunId = 'f0000000-0000-4000-8000-000000000003';
  const db = createFrontendMockDb(runId, runningRunId);

  const app = createApp({
    routeDeps: {
      db,
      config: {
        nvidiaApiKeys: [],
        openrouterApiKeys: [],
        groqApiKeys: [],
        llmMock: false,
        accessPasscode: '',
        rateLimitRunsPerHour: 20,
        maxPagesPerRun: 40,
        artifactsDir: './data/test-frontend',
        allowPrivateTargets: true,
      },
      queueStatus: () => ({ runningCount: 0, queuedCount: 0, maxConcurrent: 1, maxQueue: 10 }),
    },
  });
  const baseUrl = await startServer(app, cleanups);

  const authApp = createApp({
    routeDeps: {
      db,
      config: {
        nvidiaApiKeys: ['nvapi-1'],
        openrouterApiKeys: [],
        groqApiKeys: [],
        llmMock: true,
        accessPasscode: 'secret-pass',
        rateLimitRunsPerHour: 20,
        maxPagesPerRun: 40,
        artifactsDir: './data/test-frontend-auth',
        allowPrivateTargets: true,
      },
    },
  });
  const authUrl = await startServer(authApp, cleanups);

  const browser = await chromium.launch({ headless: true });
  cleanups.push(() => browser.close());

  const pagesToCheck = [
    { name: 'New Run', url: `${baseUrl}/`, readySelector: '#new-run-form' },
    { name: 'Live Run', url: `${baseUrl}/run.html?id=${runId}`, readySelector: '#log-console .log-row' },
    { name: 'Report', url: `${baseUrl}/report.html?id=${runId}`, readySelector: '#findings-list > *' },
    { name: 'History', url: `${baseUrl}/history.html`, readySelector: '#runs-tbody tr' },
    { name: 'Ops', url: `${baseUrl}/ops.html`, readySelector: '#ops-llm-tbody tr' },
    { name: 'Login', url: `${authUrl}/login.html`, readySelector: '#login-form' },
  ];

  return { runId, runningRunId, baseUrl, authUrl, browser, pagesToCheck };
}

async function assertViewportPages(browser, pagesToCheck, vp) {
  const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  for (const target of pagesToCheck) {
    await page.goto(target.url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(target.readySelector);

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(
      overflow.scrollWidth,
      `${target.name} (${vp.label}) overflowed horizontally`,
    ).toBeLessThanOrEqual(overflow.innerWidth);

    if (target.name !== 'Login') {
      expect(await page.getAttribute('.skip-link', 'href')).toBe('#main-content');
      expect(await page.locator('#main-content').count()).toBe(1);
    }

    if (vp.label === 'mobile' && target.name === 'New Run') {
      const toggle = page.locator('#nav-toggle-btn');
      const nav = page.locator('#primary-nav');
      expect(await toggle.isVisible()).toBe(true);
      expect(await toggle.getAttribute('aria-expanded')).toBe('false');
      expect(await nav.evaluate((el) => el.classList.contains('is-open'))).toBe(false);
      await toggle.click();
      expect(await toggle.getAttribute('aria-expanded')).toBe('true');
      expect(await nav.evaluate((el) => el.classList.contains('is-open'))).toBe(true);
      await toggle.click();
      expect(await toggle.getAttribute('aria-expanded')).toBe('false');
    }

    const axe = await new AxeBuilder({ page }).analyze();
    const serious = axe.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    );
    expect(
      serious,
      `${target.name} (${vp.label}) axe violations: ${JSON.stringify(serious.map((v) => ({ id: v.id, nodes: v.nodes.length })))}`,
    ).toEqual([]);
  }

  expect(pageErrors).toEqual([]);
  await context.close();
}

describe('Frontend Design System, Responsive Layout, UX, and Accessibility', () => {
  const cleanups = [];
  let harness;

  beforeAll(async () => {
    harness = await setupFrontendHarness(cleanups);
  });

  afterAll(async () => {
    resetSseState();
    resetEventState();
    resetRateLimiters();
    while (cleanups.length) {
      await cleanups.pop()();
    }
  });

  it('passes mobile (375x812) responsive layout, nav toggle, and axe checks across all pages', { timeout: 90_000 }, async () => {
    await assertViewportPages(harness.browser, harness.pagesToCheck, {
      label: 'mobile',
      width: 375,
      height: 812,
    });
  });

  it('passes desktop (1366x768) responsive layout, landmarks, and axe checks across all pages', { timeout: 90_000 }, async () => {
    await assertViewportPages(harness.browser, harness.pagesToCheck, {
      label: 'desktop',
      width: 1366,
      height: 768,
    });
  });

  it('supports inline URL validation, file upload summary, history filters, and Escape modal dismiss', async () => {
    const { runningRunId, baseUrl, browser } = harness;
    const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);

    // 1. Missing LLM keys system banner + inline URL validation + file upload summary
    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#system-banner:not(.hidden)');
    expect(await page.locator('#system-banner').isVisible()).toBe(true);
    expect(await page.locator('#system-banner').textContent()).toContain('No LLM API keys');

    // Empty submit shows inline #url-error without duplicating in #form-error
    await page.click('#submit-btn');
    expect(await page.locator('#url-error').isVisible()).toBe(true);
    expect(await page.locator('#form-error').isVisible()).toBe(false);

    await page.fill('#url', 'not-a-valid-url');
    await page.locator('#url').blur();
    expect(await page.locator('#url-error').isVisible()).toBe(true);
    expect(await page.getAttribute('#url', 'aria-invalid')).toBe('true');

    await page.fill('#url', 'https://example.test');
    expect(await page.locator('#url-error').isVisible()).toBe(false);
    expect(await page.getAttribute('#url', 'aria-invalid')).toBeNull();

    await page.setInputFiles('#specFiles', {
      name: 'requirements.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from('# Spec\n- User can sign in.\n'),
    });
    expect(await page.locator('#spec-files-summary').isVisible()).toBe(true);
    expect(await page.locator('#spec-files-summary').textContent()).toContain('1 file(s) selected');

    // 2. History search, status filters, humanized mode label, and Replay action
    await page.goto(`${baseUrl}/history.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#runs-tbody tr');
    expect(await page.locator('#runs-tbody tr').count()).toBe(3);

    await page.fill('#history-search', 'alpha.test');
    expect(await page.locator('#runs-tbody tr').count()).toBe(1);
    expect(await page.locator('#runs-tbody').textContent()).toContain('https://alpha.test/docs');

    await page.fill('#history-search', '');
    await page.selectOption('#history-status', 'done');
    expect(await page.locator('#runs-tbody tr').count()).toBe(1);
    expect(await page.locator('#runs-tbody').textContent()).toContain('https://example.test/shop');
    expect(await page.locator('#runs-tbody').textContent()).toContain('Spec-Guided');
    expect(await page.locator('#runs-tbody .replay-btn').count()).toBe(1);

    // 3. Report page displays A11y KPI & 1-click quick-label pills
    await page.goto(`${baseUrl}/report.html?id=${harness.runId}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#kpi-a11y');
    expect(await page.locator('#kpi-a11y').textContent()).toBe('1');
    expect(await page.locator('.quick-label-btn').count()).toBeGreaterThan(0);

    // 4. Run page hides test-ask without debug=1, shows phase stepper, and Escape closes ask_user modal
    await page.goto(`${baseUrl}/run.html?id=${runningRunId}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#phase-stepper');
    expect(await page.locator('#test-ask-btn').isVisible()).toBe(false);

    await page.goto(`${baseUrl}/run.html?id=${runningRunId}&debug=1`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#test-ask-btn');
    await page.click('#test-ask-btn');
    await page.waitForSelector('#ask-modal:not(.hidden)');
    expect(await page.locator('#ask-modal').isVisible()).toBe(true);
    await page.keyboard.press('Escape');
    await page.waitForSelector('#ask-modal.hidden', { state: 'attached' });
    expect(await page.locator('#ask-modal').isVisible()).toBe(false);

    await context.close();
  });
});
