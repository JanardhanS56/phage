import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { aggregateExperimentsFromDb, renderComparisonMarkdown } from '../src/eval/aggregate.js';
import { evaluateBenchmark, loadBenchmark, parseEvalArgs } from '../src/eval/evaluate.js';
import { computeRunMetrics, matchFindingsToIssues } from '../src/eval/metrics.js';
import { askUser, getRunVault, resetAskState } from '../src/orchestrator/ask.js';

function createEvalMockDb() {
  const experiments = [];
  const runs = [];
  const specs = [];
  const testCases = [];
  const findings = [];
  const llmCalls = [];
  let expSeq = 0;
  let runSeq = 0;

  return {
    experiments,
    runs,
    findings,
    query: vi.fn(async (sql, params = []) => {
      if (sql.includes('INSERT INTO experiments')) {
        let exp = experiments.find((e) => e.name === params[0]);
        if (!exp) {
          expSeq += 1;
          exp = { id: `exp-${expSeq}`, name: params[0], hypothesis: params[1], notes: params[2] };
          experiments.push(exp);
        }
        return { rows: [exp] };
      }
      if (sql.includes('INSERT INTO runs')) {
        runSeq += 1;
        const row = {
          id: `c0000000-0000-4000-8000-${String(runSeq).padStart(12, '0')}`,
          experiment_id: params[1],
          url: params[2],
          mode: params[3],
          status: 'done',
          config: JSON.parse(params[8] || '{}'),
          replay_of: params[9] || null,
          started_at: new Date(Date.now() - 2000).toISOString(),
          finished_at: new Date().toISOString(),
          summary: { pagesVisited: 2 },
        };
        runs.push(row);
        return { rows: [{ ...row }] };
      }
      if (sql.includes('FROM runs WHERE id')) {
        const r = runs.find((x) => x.id === params[0]);
        return { rows: r ? [{ ...r }] : [] };
      }
      if (sql.startsWith('UPDATE runs SET')) {
        const id = params[params.length - 1];
        const r = runs.find((x) => x.id === id);
        if (r && params[0] !== undefined) {
          if (sql.includes('summary =')) {
            r.summary = typeof params[0] === 'string' ? JSON.parse(params[0]) : params[0];
          } else if (sql.includes('status =')) {
            r.status = params[0];
          }
        }
        return { rows: r ? [{ ...r }] : [] };
      }
      if (sql.includes('INSERT INTO specs')) {
        const row = { id: `spec-${specs.length + 1}`, run_id: params[0], format: params[1], requirements: JSON.parse(params[4]) };
        specs.push(row);
        return { rows: [row] };
      }
      if (sql.includes('FROM specs WHERE run_id')) {
        return { rows: specs.filter((s) => s.run_id === params[0]) };
      }
      if (sql.includes('FROM test_cases WHERE run_id')) {
        return { rows: testCases.filter((t) => t.run_id === params[0]) };
      }
      if (sql.includes('FROM findings WHERE run_id')) {
        return { rows: findings.filter((f) => f.run_id === params[0]) };
      }
      if (sql.includes('UPDATE findings SET matched_bug_id')) {
        const f = findings.find((x) => x.id === params[1]);
        if (f) f.matched_bug_id = params[0];
        return { rows: f ? [f] : [] };
      }
      if (sql.includes('FROM llm_calls WHERE run_id')) {
        return { rows: llmCalls.filter((c) => c.run_id === params[0]) };
      }
      if (sql.includes('FROM runs r') && sql.includes('JOIN experiments e')) {
        return {
          rows: runs.map((r) => ({
            id: r.id,
            experiment_name: experiments.find((e) => e.id === r.experiment_id)?.name || 'exp',
            config: r.config,
            summary: r.summary,
            created_at: new Date().toISOString(),
          })),
        };
      }
      return { rows: [] };
    }),
    seedFinding(f) {
      findings.push(f);
    },
    seedTestCase(tc) {
      testCases.push(tc);
    },
    seedLlmCall(c) {
      llmCalls.push(c);
    },
  };
}

describe('Phase 12 – Evaluation, ablations, and metrics', () => {
  const cleanups = [];
  afterEach(async () => {
    resetAskState();
    while (cleanups.length) await cleanups.pop()();
  });

  it('loads benchmark registry files and computes BASEPLAN section 12 metrics accurately', async () => {
    const satvam = await loadBenchmark('satvam');
    expect(satvam.url).toBe('https://satvam.vercel.app/');
    expect(satvam.knownIssues.length).toBeGreaterThanOrEqual(2);

    const parsed = parseEvalArgs([
      '--bench', 'satvam', '--repeat', '2', '--experiment', 'ablation-test',
      '--no-skills', '--no-heal', '--single-model', '--no-passive', '--baseline',
    ]);
    expect(parsed).toMatchObject({
      bench: 'satvam',
      repeat: 2,
      experiment: 'ablation-test',
      noSkills: true,
      noHeal: true,
      singleModel: true,
      noPassive: true,
      baseline: true,
    });

    const match = matchFindingsToIssues(
      [
        { id: 'f1', detector: 'secret_leak', title: 'Exposed Groq API key' },
        { id: 'f2', detector: 'axe', title: 'Minimum color contrast failure' },
      ],
      [
        ...satvam.knownIssues,
        { id: 'KI-NO', description: 'Static memory leak', detectableBlackBox: 'no' },
      ],
    );
    expect(match.matchedBugIds).toEqual(['KI-1', 'KI-2']);

    const metrics = computeRunMetrics({
      run: { started_at: new Date(0).toISOString(), finished_at: new Date(5000).toISOString(), summary: { pagesVisited: 3 } },
      specs: [{ requirements: [{ id: 'R1' }, { id: 'R2' }] }],
      sitePages: [{ url: '/', forms: [{}] }, { url: '/shop', forms: [] }, { url: '/products', forms: [] }],
      testCases: [
        { id: 'tc1', requirement_id: 'R1' },
        { id: 'tc2', requirement_id: 'R2' },
      ],
      results: [
        { id: 'r1', test_case_id: 'tc1', attempt: 1, status: 'pass', heals: 1 },
        { id: 'r2', test_case_id: 'tc2', attempt: 1, status: 'fail', heals: 0 },
      ],
      findings: [
        { id: 'f1', test_result_id: 'r1', kind: 'passive', detector: 'secret_leak', title: 'Exposed API key', human_label: 'true_bug' },
        { id: 'f2', test_result_id: 'r2', kind: 'bad_test', detector: 'assertion', title: 'Bad selector', human_label: 'bad_test' },
      ],
      llmCalls: [
        { role: 'explorer', tier: 'fast', prompt_tokens: 100, completion_tokens: 50, cache_hit: false },
        { role: 'planner', tier: 'smart', prompt_tokens: 0, completion_tokens: 0, cache_hit: true },
      ],
      events: [{ type: 'ask_user' }],
      benchmark: {
        knownIssues: [...satvam.knownIssues, { id: 'KI-NO', detectableBlackBox: 'no' }],
        knownPages: 3,
        knownForms: 1,
      },
    });

    expect(metrics.validTestRate).toBe(0.5);
    expect(metrics.bugDetectionRate).toBe(0.5);
    expect(metrics.nonBlackBoxIssuesCount).toBe(1);
    expect(metrics.findingPrecision).toBe(0.5);
    expect(metrics.requirementCoverage).toBe(1);
    expect(metrics.pageCoverage).toBe(1);
    expect(metrics.formCoverage).toBe(1);
    expect(metrics.cacheHitRate).toBe(0.5);
    expect(metrics.healsPerTest).toBe(0.5);
    expect(metrics.askUserCount).toBe(1);
    expect(metrics.wallTimeMs).toBe(5000);
  });

  it('runs evaluateBenchmark with ablations, updates matched_bug_id, writes eval.json/eval.md, and aggregates comparison table', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'phage-eval-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const db = createEvalMockDb();
    const res = await evaluateBenchmark({
      bench: 'satvam',
      repeat: 2,
      experiment: 'opt-vs-replay',
      replay: true,
      noSkills: true,
      noHeal: true,
      db,
      outputDir: tmpDir,
      executeRunFn: async (runId) => {
        db.seedTestCase({ id: `tc-${runId}`, run_id: runId, local_id: 'T1', requirement_id: 'R1' });
        db.seedFinding({ id: `f-${runId}`, run_id: runId, detector: 'secret_leak', title: 'Exposed API key', kind: 'passive' });
        db.seedLlmCall({ run_id: runId, role: 'explorer', tier: 'fast', prompt_tokens: 120, completion_tokens: 40, cache_hit: false });
        return { status: 'done', summary: { pagesVisited: 3, durationMs: 1200 } };
      },
    });

    expect(db.runs).toHaveLength(2);
    expect(db.runs[0].mode).toBe('full');
    expect(db.runs[1].mode).toBe('replay');
    expect(db.runs[0].config.ablations).toMatchObject({ noSkills: true, noHeal: true, replay: true });
    expect(db.runs[0].summary.evalMetrics.matchedBugIds).toContain('KI-1');
    expect(db.findings[0].matched_bug_id).toBe('KI-1');

    const evalJson = JSON.parse(await fs.readFile(path.join(tmpDir, 'eval.json'), 'utf8'));
    const evalMd = await fs.readFile(path.join(tmpDir, 'eval.md'), 'utf8');
    expect(evalJson.aggregated.repeats).toBe(2);
    expect(evalMd).toContain('| Experiment | Benchmark |');

    const agg = await aggregateExperimentsFromDb({ db });
    expect(agg.entries).toHaveLength(1);
    expect(renderComparisonMarkdown(agg.entries)).toContain('opt-vs-replay');

    // Labelling findings after eval updates precision in aggregateExperimentsFromDb
    db.findings[0].human_label = 'true_bug';
    db.findings[1].human_label = 'false_positive';
    const aggAfterLabel = await aggregateExperimentsFromDb({ db });
    expect(aggAfterLabel.entries[0].aggregated.findingPrecision).toBe(0.5);
    expect(aggAfterLabel.entries[0].aggregated.falsePositiveRate).toBe(0.5);

    // Same experiment name on a different benchmark stays a separate row
    db.runs.push({
      id: 'c0000000-0000-4000-8000-000000000099',
      experiment_id: db.experiments[0].id,
      config: { benchmark: 'train-resque' },
      summary: { evalMetrics: { ...db.runs[0].summary.evalMetrics } },
    });
    const aggMultiBench = await aggregateExperimentsFromDb({ db });
    expect(aggMultiBench.entries).toHaveLength(2);
    expect(aggMultiBench.entries.map((e) => e.benchmark)).toEqual(['satvam', 'train-resque']);
  });

  it('handles ask_user in evaluateBenchmark via skipAuth or onAskUser without storing credentials', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'phage-eval-ask-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

    expect(parseEvalArgs(['--bench', 'train-resque', '--skip-auth']).skipAuth).toBe(true);

    const db = createEvalMockDb();
    await evaluateBenchmark({
      bench: 'train-resque',
      repeat: 1,
      experiment: 'skip-auth-test',
      skipAuth: true,
      db,
      outputDir: tmpDir,
      executeRunFn: async (runId) => {
        const res = await askUser(
          runId,
          { kind: 'credentials', role: 'user', question: 'Login?', fields: ['username', 'password'] },
          { db, timeoutMs: 2000 },
        );
        expect(res).toBeNull();
        expect(getRunVault(runId)).toBeNull();
        return { status: 'done', summary: { pagesVisited: 1 } };
      },
    });

    let vaultPassword = null;
    await evaluateBenchmark({
      bench: 'train-resque',
      repeat: 1,
      experiment: 'vault-auth-test',
      db,
      outputDir: tmpDir,
      onAskUser: async () => ({ username: 'tester@example.com', password: 'vault-secret-value' }),
      executeRunFn: async (runId) => {
        const res = await askUser(
          runId,
          { kind: 'credentials', role: 'user', question: 'Login?', fields: ['username', 'password'] },
          { db, timeoutMs: 2000 },
        );
        expect(res.placeholders.password).toBe('{{cred.user.password}}');
        vaultPassword = getRunVault(runId)?.get('user', 'password');
        return { status: 'done', summary: { pagesVisited: 1 } };
      },
    });
    expect(vaultPassword).toBe('vault-secret-value');
  });
});
