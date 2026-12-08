import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { getPool } from '../db/pool.js';
import { listFindings } from '../db/repo.js';
import { aggregateRunMetrics } from './metrics.js';

function fmtPct(v) {
  if (v === null || v === undefined) return '-';
  return `${Math.round(Number(v) * 100)}%`;
}

function fmtNum(v, decimals = 1) {
  if (v === null || v === undefined) return '-';
  const n = Number(v);
  return Number.isInteger(n) ? String(n) : n.toFixed(decimals);
}

/**
 * Render a Markdown comparison table from evaluated experiment summaries.
 * @param {Array<{ experiment: string, benchmark?: string, aggregated: Record<string, any> }>} entries
 */
export function renderComparisonMarkdown(entries = []) {
  const lines = [
    '| Experiment | Benchmark | Repeats | Valid Test % | Bug Detect % | Precision | Req Cov % | LLM Calls | Planner Calls | Tokens | Cache Hit % | Heals/Test | Wall Time (ms) |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];

  for (const e of entries) {
    const a = e.aggregated || {};
    lines.push(
      `| ${e.experiment} | ${e.benchmark || '-'} | ${a.repeats ?? 0} | ${fmtPct(a.validTestRate)} | ${fmtPct(a.bugDetectionRate)} | ${fmtPct(a.findingPrecision)} | ${fmtPct(a.requirementCoverage)} | ${fmtNum(a.llmCalls)} | ${fmtNum(a.plannerCalls)} | ${fmtNum(a.tokens, 0)} | ${fmtPct(a.cacheHitRate)} | ${fmtNum(a.healsPerTest, 2)} | ${fmtNum(a.wallTimeMs, 0)} |`,
    );
  }

  return lines.join('\n');
}

async function refreshPrecisionFromFindings(runId, evalMetrics, db) {
  if (!runId) return evalMetrics;
  const findings = await listFindings(runId, db).catch(() => null);
  if (!Array.isArray(findings) || findings.length === 0) return evalMetrics;

  const labelled = findings.filter((f) => f.human_label || f.humanLabel);
  if (labelled.length === 0) return evalMetrics;

  const trueBugs = labelled.filter((f) => (f.human_label || f.humanLabel) === 'true_bug').length;
  const falsePositives = labelled.filter((f) => (f.human_label || f.humanLabel) === 'false_positive').length;
  return {
    ...evalMetrics,
    findingPrecision: Number((trueBugs / labelled.length).toFixed(4)),
    falsePositiveRate: Number((falsePositives / labelled.length).toFixed(4)),
  };
}

/**
 * Query evaluated runs grouped by experiment and benchmark from Postgres and produce a
 * Markdown comparison table, recomputing precision from current finding labels.
 */
export async function aggregateExperimentsFromDb({ db = getPool(), experimentNames = null } = {}) {
  const res = await db.query(
    `SELECT r.id, e.name AS experiment_name, r.config, r.summary, r.created_at
     FROM runs r
     JOIN experiments e ON e.id = r.experiment_id
     WHERE r.summary IS NOT NULL AND r.summary ? 'evalMetrics'
     ORDER BY r.created_at ASC`,
  );

  const byExp = new Map();
  for (const row of res.rows || []) {
    if (experimentNames && !experimentNames.includes(row.experiment_name)) continue;
    const benchmark = row.config?.benchmark || '-';
    const key = `${row.experiment_name}::${benchmark}`;
    if (!byExp.has(key)) {
      byExp.set(key, {
        experiment: row.experiment_name,
        benchmark,
        metrics: [],
      });
    }
    const refreshed = await refreshPrecisionFromFindings(row.id, row.summary.evalMetrics, db);
    byExp.get(key).metrics.push(refreshed);
  }

  const entries = Array.from(byExp.values()).map((g) => ({
    experiment: g.experiment,
    benchmark: g.benchmark,
    aggregated: aggregateRunMetrics(g.metrics),
  }));

  return {
    entries,
    markdown: renderComparisonMarkdown(entries),
  };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const db = getPool();
  try {
    const out = await aggregateExperimentsFromDb({ db });
    console.log(out.markdown);
  } finally {
    await db.end();
  }
}
