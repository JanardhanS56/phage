import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVault } from '../src/browser/vault.js';
import { resetBudget } from '../src/llm/budget.js';
import { resetMemoryCache } from '../src/llm/cache.js';
import { resetCircuitBreakers } from '../src/llm/router.js';
import { resetEventState } from '../src/orchestrator/events.js';
import { assembleReportData, buildReports } from '../src/report/build.js';
import { resetRateLimiters } from '../src/security/ratelimit.js';
import { createApp } from '../src/server/index.js';
import { dedupeFindings, triageFailures } from '../src/triage/triage.js';

function createReportMockDb(runId) {
  const run = {
    id: runId,
    url: 'https://app.example.test',
    mode: 'full',
    status: 'done',
    created_at: new Date().toISOString(),
    started_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    summary: { pagesVisited: 2 },
  };
  const specs = [{ id: 's1', run_id: runId, format: 'md', requirements: [{ id: 'R1', text: 'Login works', source: 'spec', confidence: 0.9 }] }];
  const testCases = [
    { id: 'tc-1', run_id: runId, local_id: 'T1', requirement_id: 'R1', title: 'Login valid', category: 'auth', priority: 'high', origin: 'planner', steps: [] },
    { id: 'tc-2', run_id: runId, local_id: 'T2', requirement_id: 'R1', title: 'Checkout submit', category: 'functional', priority: 'high', origin: 'planner', steps: [] },
  ];
  const testResults = [
    { id: 'tr-1', test_case_id: 'tc-1', attempt: 1, status: 'fail', duration_ms: 420, failed_step: 1, error: 'Transient timeout', heals: 0 },
    { id: 'tr-2', test_case_id: 'tc-2', attempt: 1, status: 'fail', duration_ms: 510, failed_step: 2, error: 'HTTP 500 on POST /submit', heals: 0 },
  ];
  const findings = [];
  const artifacts = [];
  const llmCalls = [];
  const events = [];
  let artSeq = 0;
  let findSeq = 0;

  return {
    run,
    findings,
    artifacts,
    llmCalls,
    events,
    query: vi.fn(async (sql, params = []) => {
      if (sql.includes('FROM runs WHERE id')) return { rows: [{ ...run }] };
      if (sql.includes('FROM specs WHERE run_id')) return { rows: specs };
      if (sql.includes('FROM test_cases WHERE run_id')) return { rows: testCases };
      if (sql.includes('FROM test_results tr')) {
        return {
          rows: testResults.map((tr) => {
            const tc = testCases.find((t) => t.id === tr.test_case_id);
            return { ...tr, local_id: tc.local_id, requirement_id: tc.requirement_id, test_title: tc.title, category: tc.category, priority: tc.priority };
          }),
        };
      }
      if (sql.includes('FROM site_pages WHERE run_id')) return { rows: [{ url: 'https://app.example.test/' }, { url: 'https://app.example.test/login' }] };
      if (sql.includes('INSERT INTO findings')) {
        findSeq += 1;
        const id = `a1000000-0000-4000-8000-${String(findSeq).padStart(12, '0')}`;
        const row = {
          id,
          run_id: params[0],
          test_result_id: params[1],
          kind: params[2],
          detector: params[3],
          severity: params[4],
          title: params[5],
          explanation: params[6],
          requirement_id: params[7],
          page_url: params[8],
          confidence: params[9],
          verdict_model: params[10],
          human_label: null,
          human_note: null,
          labeled_at: null,
        };
        findings.push(row);
        return { rows: [row] };
      }
      if (sql.includes('FROM findings WHERE run_id')) return { rows: [...findings] };
      if (sql.includes('FROM findings WHERE id')) {
        const f = findings.find((x) => x.id === params[0]);
        return { rows: f ? [{ ...f }] : [] };
      }
      if (sql.includes('UPDATE findings')) {
        const f = findings.find((x) => x.id === params[2]);
        if (!f) return { rows: [] };
        f.human_label = params[0];
        f.human_note = params[1];
        f.labeled_at = new Date().toISOString();
        return { rows: [{ ...f }] };
      }
      if (sql.includes('INSERT INTO artifacts')) {
        artSeq += 1;
        const id = `a2000000-0000-4000-8000-${String(artSeq).padStart(12, '0')}`;
        const row = { id, run_id: params[0], kind: params[1], path: params[3], bytes: params[4] };
        artifacts.push(row);
        return { rows: [row] };
      }
      if (sql.includes('FROM artifacts WHERE run_id')) return { rows: [...artifacts] };
      if (sql.includes('FROM artifacts WHERE id')) {
        const a = artifacts.find((x) => x.id === params[0]);
        return { rows: a ? [a] : [] };
      }
      if (sql.includes('INSERT INTO llm_calls')) {
        const row = {
          id: `llm-${llmCalls.length + 1}`,
          run_id: params[0],
          role: params[1],
          tier: params[2],
          provider: params[3],
          model: params[4],
          prompt_tokens: params[6],
          completion_tokens: params[7],
          cache_hit: params[9],
          skills: JSON.parse(params[13] || '[]'),
        };
        llmCalls.push(row);
        return { rows: [row] };
      }
      if (sql.includes('FROM llm_calls WHERE run_id')) return { rows: [...llmCalls] };
      if (sql.includes('MAX(seq)')) return { rows: [{ max_seq: events.length }] };
      if (sql.includes('INSERT INTO agent_events')) {
        const row = { id: events.length + 1, run_id: params[0], seq: params[1], ts: new Date().toISOString(), type: params[2], role: params[3], payload: JSON.parse(params[4]) };
        events.push(row);
        return { rows: [row] };
      }
      return { rows: [] };
    }),
  };
}

describe('Phase 10 – Triage, reports, and finding labelling', () => {
  const cleanups = [];

  beforeEach(() => {
    resetBudget();
    resetMemoryCache();
    resetCircuitBreakers();
    resetEventState();
    resetRateLimiters();
  });

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()();
  });

  it('detects flaky tests on rerun without LLM calls, triages confirmed failures, and dedupes passive findings', async () => {
    const runId = 'a0000000-0000-4000-8000-000000000001';
    const db = createReportMockDb(runId);

    const rerunAttempts = new Map();
    const rerunFn = async (tc, attempt) => {
      const tid = tc.local_id || tc.id;
      rerunAttempts.set(tid, (rerunAttempts.get(tid) || 0) + 1);
      if (tid === 'T1' && attempt === 2) {
        return { status: 'pass' };
      }
      return { status: 'fail', failedStep: 2, error: 'HTTP 500 on POST /submit', evidence: { url: 'https://app.example.test/checkout' } };
    };

    const res = await triageFailures({
      runId,
      results: [
        { testId: 'T1', dbTestCaseId: 'tc-1', testResultId: 'tr-1', status: 'fail', error: 'Transient timeout' },
        { testId: 'T2', dbTestCaseId: 'tc-2', testResultId: 'tr-2', status: 'fail', error: 'HTTP 500 on POST /submit' },
      ],
      testCases: [
        { id: 'T1', dbId: 'tc-1', requirementId: 'R1', title: 'Login valid', steps: [] },
        { id: 'T2', dbId: 'tc-2', requirementId: 'R1', title: 'Checkout submit', steps: [] },
      ],
      requirements: [{ id: 'R1', text: 'Checkout and login work', source: 'spec' }],
      passiveFindings: [
        { kind: 'passive', detector: 'console_error', severity: 'major', title: 'Uncaught error', pageUrl: 'https://app.example.test/' },
        { kind: 'passive', detector: 'console_error', severity: 'major', title: 'Uncaught error', pageUrl: 'https://app.example.test/' },
      ],
      rerunFn,
      db,
      llmOptions: { mock: true },
    });

    expect(rerunAttempts.get('T1')).toBe(1);
    expect(rerunAttempts.get('T2')).toBe(2);
    expect(res.counts.flaky).toBe(1);
    expect(res.counts.appBug).toBe(1);
    expect(res.counts.passive).toBe(1);
    expect(db.llmCalls).toHaveLength(1);
    expect(db.llmCalls[0].role).toBe('triage');
    expect(db.llmCalls[0].skills.map((s) => s.name)).toContain('triage-guide');
    expect(db.events.filter((e) => e.type === 'finding')).toHaveLength(3);
  });

  it('skips redundant 3rd rerun when attempt 2 repeats an identical deterministic assertion/locator failure', async () => {
    const runId = '50000000-0000-4000-8000-000000000099';
    const db = createReportMockDb(runId);
    const rerunAttempts = new Map();
    const res = await triageFailures({
      runId,
      results: [
        {
          testId: 'T1',
          dbTestCaseId: 'tc-1',
          testResultId: 'tr-1',
          status: 'fail',
          failedStep: 1,
          error: 'Text assertion failed: expected contains "Publish", got "Dashboard"',
          evidence: { url: 'https://app.example.test/preview' },
        },
      ],
      testCases: [{ id: 'T1', dbId: 'tc-1', requirementId: 'R1', title: 'Preview publish check', steps: [] }],
      requirements: [{ id: 'R1', text: 'Preview renders Publish button', source: 'spec' }],
      rerunFn: async (tc) => {
        rerunAttempts.set(tc.id, (rerunAttempts.get(tc.id) || 0) + 1);
        return {
          status: 'fail',
          failedStep: 1,
          error: 'Text assertion failed: expected contains "Publish", got "Dashboard"',
          evidence: { url: 'https://app.example.test/preview' },
        };
      },
      db,
      llmOptions: { mock: true },
    });

    expect(rerunAttempts.get('T1')).toBe(1);
    expect(res.counts.appBug).toBe(1);
  });

  it('triages multiple failures concurrently while preserving finding order', async () => {
    const runId = '50000000-0000-4000-8000-000000000100';
    const db = createReportMockDb(runId);
    let inFlight = 0;
    let maxInFlight = 0;
    const res = await triageFailures({
      runId,
      results: [
        { testId: 'T1', dbTestCaseId: 'tc-1', testResultId: 'tr-1', status: 'fail', error: 'Err 1' },
        { testId: 'T2', dbTestCaseId: 'tc-2', testResultId: 'tr-2', status: 'fail', error: 'Err 2' },
        { testId: 'T3', dbTestCaseId: 'tc-3', testResultId: 'tr-3', status: 'fail', error: 'Err 3' },
      ],
      testCases: [
        { id: 'T1', dbId: 'tc-1', requirementId: 'R1', title: 'Case 1', steps: [] },
        { id: 'T2', dbId: 'tc-2', requirementId: 'R2', title: 'Case 2', steps: [] },
        { id: 'T3', dbId: 'tc-3', requirementId: 'R3', title: 'Case 3', steps: [] },
      ],
      requirements: [
        { id: 'R1', text: 'Req 1', source: 'spec' },
        { id: 'R2', text: 'Req 2', source: 'spec' },
        { id: 'R3', text: 'Req 3', source: 'spec' },
      ],
      concurrency: 3,
      rerunFn: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        inFlight -= 1;
        return { status: 'fail', failedStep: 0, error: 'Err', evidence: { url: 'https://app.example.test/' } };
      },
      db,
      llmOptions: { mock: true },
    });

    expect(maxInFlight).toBeGreaterThan(1);
    expect(res.newlyCreated.map((f) => f.requirementId)).toEqual(['R1', 'R2', 'R3']);
  });

  it('groups repeated site-wide passive findings across pages and report assembly without merging distinct rules (Bug B)', async () => {
    const grouped = dedupeFindings([
      {
        kind: 'passive',
        detector: 'secret_leak',
        severity: 'critical',
        title: 'Exposed Groq API key (gsk_***6r) in /assets/index-PgfzHZw2.js',
        explanation: 'Detected Groq API key matching gsk_***6r inside /assets/index-PgfzHZw2.js.',
        pageUrl: 'https://satvam.vercel.app/',
      },
      {
        kind: 'passive',
        detector: 'secret_leak',
        severity: 'critical',
        title: 'Exposed Groq API key (gsk_***6r) in /assets/index-PgfzHZw2.js',
        explanation: 'Detected Groq API key matching gsk_***6r inside /assets/index-PgfzHZw2.js.',
        pageUrl: 'https://satvam.vercel.app/shop',
      },
      {
        kind: 'passive',
        detector: 'secret_leak',
        severity: 'critical',
        title: 'Exposed Groq API key (gsk_***6r) in /assets/index-PgfzHZw2.js',
        explanation: 'Detected Groq API key matching gsk_***6r inside /assets/index-PgfzHZw2.js.',
        pageUrl: 'https://satvam.vercel.app/products',
      },
      {
        kind: 'passive',
        detector: 'axe',
        severity: 'major',
        title: 'Accessibility (serious): Elements must meet minimum color contrast ratio thresholds',
        explanation: 'Contrast rule (12 node(s), rule: color-contrast).',
        pageUrl: 'https://satvam.vercel.app/',
      },
      {
        kind: 'passive',
        detector: 'axe',
        severity: 'major',
        title: 'Accessibility (serious): Elements must meet minimum color contrast ratio thresholds',
        explanation: 'Contrast rule (12 node(s), rule: color-contrast).',
        pageUrl: 'https://satvam.vercel.app/shop',
      },
      {
        kind: 'passive',
        detector: 'axe',
        severity: 'major',
        title: 'Accessibility (serious): Buttons must have discernible text',
        explanation: 'Button name rule.',
        pageUrl: 'https://satvam.vercel.app/',
      },
      {
        kind: 'passive',
        detector: 'http_5xx',
        severity: 'critical',
        title: 'HTTP 503 on /api/journeys?ts=1',
        explanation: 'Server error 503.',
        pageUrl: 'https://train-resque.vercel.app/',
      },
      {
        kind: 'passive',
        detector: 'http_5xx',
        severity: 'critical',
        title: 'HTTP 503 on /api/journeys?ts=2',
        explanation: 'Server error 503.',
        pageUrl: 'https://train-resque.vercel.app/simulation',
      },
    ]);

    expect(grouped).toHaveLength(4);
    expect(grouped[0].explanation).toContain('Observed 3× across 3 pages: /, /shop, /products');
    expect(grouped[1].explanation).toContain('Observed 2× across 2 pages: /, /shop');
    expect(grouped[3].explanation).toContain('Observed 2× across 2 pages: /, /simulation');

    const secondPass = dedupeFindings(grouped);
    expect(secondPass).toHaveLength(4);
    expect(secondPass[0].explanation).toBe(grouped[0].explanation);

    // Also verify assembleReportData collapses duplicate passive DB rows cleanly.
    const runId = 'a0000000-0000-4000-8000-000000000009';
    const db = createReportMockDb(runId);
    for (const url of ['https://satvam.vercel.app/', 'https://satvam.vercel.app/shop', 'https://satvam.vercel.app/products']) {
      await db.query(
        `INSERT INTO findings (run_id, test_result_id, kind, detector, severity, title, explanation, requirement_id, page_url, confidence, verdict_model, matched_bug_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
        [runId, null, 'passive', 'secret_leak', 'critical', 'Exposed Groq API key (gsk_***6r) in /assets/index-PgfzHZw2.js', 'Detected Groq API key matching gsk_***6r.', null, url, null, null, null],
      );
    }
    const report = await assembleReportData(runId, { db });
    expect(report.findings).toHaveLength(1);
    expect(report.summary.findingsTotal).toBe(1);
    expect(report.findings[0].explanation).toContain('Observed 3× across 3 pages: /, /shop, /products');

    // Verify duplicate screenshot artifact paths (from legacy triage reruns) are deduplicated in reports.
    await db.query(
      `INSERT INTO artifacts (run_id, kind, sha256, path, bytes) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [runId, 'screenshot', null, `${runId}/fail-T1-step-1.png`, 57349],
    );
    await db.query(
      `INSERT INTO artifacts (run_id, kind, sha256, path, bytes) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [runId, 'screenshot', null, `${runId}/fail-T1-step-1.png`, 30414],
    );
    await db.query(
      `INSERT INTO artifacts (run_id, kind, sha256, path, bytes) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [runId, 'screenshot', null, `${runId}/fail-T1-step-1-attempt-2.png`, 30500],
    );
    const dedupedReport = await assembleReportData(runId, { db });
    expect(dedupedReport.screenshots).toHaveLength(2);
    expect(dedupedReport.screenshots.map((s) => s.path)).toEqual([
      `${runId}/fail-T1-step-1.png`,
      `${runId}/fail-T1-step-1-attempt-2.png`,
    ]);
    expect(dedupedReport.screenshots[0].bytes).toBe(30414);
  });

  it('suppresses redundant generic HTTP console errors and strips Playwright call logs from dead_link explanations', () => {
    const deduped = dedupeFindings([
      {
        kind: 'passive',
        detector: 'http_5xx',
        severity: 'critical',
        title: 'HTTP 500 on /report/roads',
        explanation: 'Same-origin server error 500.',
        pageUrl: 'https://app.example.test/report/roads',
      },
      {
        kind: 'passive',
        detector: 'console_error',
        severity: 'major',
        title: 'Console error: Failed to load resource: the server responded with a status of 500 ()',
        explanation: 'Failed to load resource: the server responded with a status of 500 ()',
        pageUrl: 'https://app.example.test/report/roads',
      },
      {
        kind: 'passive',
        detector: 'console_error',
        severity: 'major',
        title: 'Console error: Error: Rate limit exceeded',
        explanation: 'Rate limit exceeded',
        pageUrl: 'https://app.example.test/report/roads',
      },
      {
        kind: 'passive',
        detector: 'dead_link',
        severity: 'major',
        title: 'Dead internal link (unreachable): /report',
        explanation: 'Internal link https://app.example.test/report failed: Timeout 5000ms exceeded.\nCall log:\n  - -> HEAD https://app.example.test/report\n  - user-agent: Mozilla/5.0',
        pageUrl: 'https://app.example.test/track',
      },
    ]);

    expect(deduped).toHaveLength(3);
    expect(deduped.some((f) => f.title.includes('Failed to load resource'))).toBe(false);
    expect(deduped.find((f) => f.detector === 'dead_link').explanation).toBe(
      'Internal link https://app.example.test/report failed: Timeout 5000ms exceeded.',
    );
  });

  it('builds redacted JSON/MD/HTML reports and supports API downloads and UI labelling via PATCH /api/findings/:id', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'phage-report-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const runId = 'a0000000-0000-4000-8000-000000000002';
    const db = createReportMockDb(runId);
    const vault = createVault();
    vault.set('user', { password: 'UltraSecretReportPassword99!' });

    await db.query(
      `INSERT INTO findings (run_id, test_result_id, kind, detector, severity, title, explanation, requirement_id, page_url, confidence, verdict_model, matched_bug_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
      [
        runId,
        'tr-2',
        'app_bug',
        'assertion',
        'critical',
        'Checkout failed with UltraSecretReportPassword99!',
        'Server crashed with 500',
        'R1',
        'https://app.example.test/checkout',
        0.92,
        'mock',
        null,
      ],
    );

    const built = await buildReports(runId, { db, artifactsDir: tmpDir, vault });
    expect(built.artifacts.map((a) => a.kind)).toEqual(['report_json', 'report_md', 'report_html']);
    expect(built.markdown).not.toContain('UltraSecretReportPassword99!');
    expect(built.html).not.toContain('UltraSecretReportPassword99!');
    expect(built.html).toContain('--yellow: #FFF3B0');
    expect(built.markdown).toContain('## Website Bugs');
    expect(built.markdown).toContain('## Accessibility Issues');
    expect(built.html).toContain('Website Bugs (1)');

    const cfg = {
      maxPagesPerRun: 10,
      artifactsDir: tmpDir,
      headless: true,
      viewportWidth: 1366,
      viewportHeight: 768,
      askUserTimeoutMs: 5000,
      allowPrivateTargets: true,
      accessPasscode: '',
      rateLimitRunsPerHour: 20,
      llmMock: true,
    };
    const app = createApp({ routeDeps: { db, config: cfg } });
    const apiServer = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    cleanups.push(() => {
      apiServer.closeAllConnections?.();
      return new Promise((r) => apiServer.close(r));
    });
    const baseUrl = `http://127.0.0.1:${apiServer.address().port}`;

    // Verify downloadable report formats
    const mdRes = await fetch(`${baseUrl}/api/runs/${runId}/report?format=md`);
    expect(mdRes.status).toBe(200);
    expect(await mdRes.text()).toContain('# Phage QA Report');

    const htmlRes = await fetch(`${baseUrl}/api/runs/${runId}/report?format=html`);
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain('PHAGE');

    // Verify web/report.html UI + PATCH /api/findings/:id via Playwright
    const browser = await chromium.launch({ headless: true });
    cleanups.push(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    const errors = [];
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });

    await page.goto(`${baseUrl}/report.html?id=${runId}`);
    await page.waitForSelector('.finding-label-select', { timeout: 8000 });
    await page.selectOption('.finding-label-select', 'true_bug');
    await page.fill('.finding-note-input', 'Reproduced manually');
    await page.click('.finding-label-form button[type="submit"]');
    await page.waitForFunction(() => document.body.textContent.includes('Label: true_bug'), null, { timeout: 8000 });

    expect(db.findings[0].human_label).toBe('true_bug');
    expect(db.findings[0].human_note).toBe('Reproduced manually');
    expect(errors).toEqual([]);
  }, 60_000);
});
