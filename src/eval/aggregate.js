import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { getPool } from '../db/pool.js';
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

/**
 * Query evaluated runs grouped by experiment from Postgres and produce a
 * Markdown comparison table.
 */
export async function aggregateExperimentsFromDb({ db = getPool(), experimentNames = null } = {}) {
  const res = await db.query(
    `SELECT e.name AS experiment_name, r.config, r.summary, r.created_at
     FROM runs r
     JOIN experiments e ON e.id = r.experiment_id
     WHERE r.summary IS NOT NULL AND r.summary ? 'evalMetrics'
     ORDER BY r.created_at ASC`,
  );

  const byExp = new Map();
  for (const row of res.rows || []) {
    if (experimentNames && !experimentNames.includes(row.experiment_name)) continue;
    if (!byExp.has(row.experiment_name)) {
      byExp.set(row.experiment_name, {
        experiment: row.experiment_name,
        benchmark: row.config?.benchmark || '-',
        metrics: [],
      });
    }
    byExp.get(row.experiment_name).metrics.push(row.summary.evalMetrics);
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
