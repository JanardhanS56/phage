import { getConfig } from '../config.js';
import { getPool } from '../db/pool.js';
import { getKeyPool } from '../llm/keypool.js';
import { getCircuitBreakerStatus } from '../llm/router.js';
import { getQueueStatus } from '../server/queue.js';

function isDbConfigured(db) {
  if (db) return true;
  const cfg = getConfig();
  return Boolean(String(process.env.TEST_DATABASE_URL || cfg.databaseUrl || '').trim());
}

export function percentile(values = [], p = 50) {
  const sorted = values
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

function classifyErrorType(errorMsg) {
  const msg = String(errorMsg || '').toLowerCase();
  if (!msg) return 'other';
  if (msg.includes('429') || msg.includes('rate limit')) return 'rate_limit_429';
  if (msg.includes('timeout') || msg.includes('timed out')) return 'timeout';
  if (/\b5\d\d\b/.test(msg) || msg.includes('upstream')) return 'upstream_5xx';
  if (msg.includes('json') || msg.includes('schema')) return 'invalid_json';
  if (msg.includes('401') || msg.includes('403') || msg.includes('unauthorized')) return 'auth_error';
  if (msg.includes('circuit open')) return 'circuit_open';
  return 'other';
}

/**
 * Aggregate live Ops metrics across Postgres (`runs`, `llm_calls`, `agent_events`)
 * and in-process runtime state (queue, keypool, circuit breakers, memory).
 */
export async function getOpsSummary({
  db = null,
  queueStatus = getQueueStatus,
  keyPool = getKeyPool(),
  circuitBreakers = getCircuitBreakerStatus,
  now = Date.now,
} = {}) {
  const hasDb = isDbConfigured(db);
  const pool = db || (hasDb ? getPool() : null);

  let runsRows = [];
  let llmRows = [];
  let eventErrRows = [];

  if (pool) {
    try {
      const [runsRes, llmRes, errEvtRes] = await Promise.all([
        pool.query(
          `SELECT id, status, mode, replay_of, created_at, started_at, finished_at, summary
           FROM runs ORDER BY created_at DESC LIMIT 500`,
        ),
        pool.query(
          `SELECT run_id, role, tier, provider, model, key_alias, prompt_tokens, completion_tokens,
                  latency_ms, cache_hit, ok, error, created_at
           FROM llm_calls ORDER BY created_at DESC LIMIT 2000`,
        ),
        pool.query(
          `SELECT type, COUNT(*)::int AS count
           FROM agent_events WHERE type IN ('error', 'warning')
           GROUP BY type`,
        ),
      ]);
      runsRows = runsRes.rows || [];
      llmRows = llmRes.rows || [];
      eventErrRows = errEvtRes.rows || [];
    } catch {
      // Fallback to in-process metrics only if DB is unavailable
    }
  }

  const runsByDayMap = new Map();
  const statusCounts = { queued: 0, running: 0, waiting_user: 0, done: 0, failed: 0, cancelled: 0 };
  const durationsMs = [];
  const errorsByType = {};
  const addErr = (type, n = 1) => {
    errorsByType[type] = (errorsByType[type] || 0) + n;
  };

  for (const r of runsRows) {
    if (r.status in statusCounts) statusCounts[r.status] += 1;
    const day = r.created_at ? new Date(r.created_at).toISOString().slice(0, 10) : 'unknown';
    runsByDayMap.set(day, (runsByDayMap.get(day) || 0) + 1);
    if (r.started_at && r.finished_at) {
      const dur = new Date(r.finished_at).getTime() - new Date(r.started_at).getTime();
      if (Number.isFinite(dur) && dur >= 0) durationsMs.push(dur);
    }
    if (r.status === 'failed') {
      addErr(`run:${classifyErrorType(r.summary?.error || '')}`, 1);
    }
  }

  const completed = statusCounts.done + statusCounts.failed;
  const successRate = completed > 0 ? Number((statusCounts.done / completed).toFixed(4)) : 1;

  const runsPerDay = Array.from(runsByDayMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-14)
    .map(([day, count]) => ({ day, count }));

  const breakdownMap = new Map();
  let cacheHits = 0;
  let rateLimit429Count = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let fastTokens = 0;
  let smartTokens = 0;
  let nonCachedCalls = 0;

  for (const c of llmRows) {
    const pt = Number(c.prompt_tokens ?? 0);
    const ct = Number(c.completion_tokens ?? 0);
    const tok = pt + ct;
    promptTokens += pt;
    completionTokens += ct;
    if (c.cache_hit) {
      cacheHits += 1;
    } else {
      nonCachedCalls += 1;
      if (c.tier === 'fast') fastTokens += tok;
      else smartTokens += tok;
    }
    if (!c.ok && c.error) {
      const kind = classifyErrorType(c.error);
      addErr(`llm:${kind}`, 1);
      if (kind === 'rate_limit_429') rateLimit429Count += 1;
    }

    const key = `${c.provider || 'unknown'}|${c.model || 'unknown'}|${c.key_alias || 'none'}|${c.tier || 'unknown'}`;
    if (!breakdownMap.has(key)) {
      breakdownMap.set(key, {
        provider: c.provider || 'unknown',
        model: c.model || 'unknown',
        keyAlias: c.key_alias || 'none',
        tier: c.tier || 'unknown',
        calls: 0,
        okCalls: 0,
        failedCalls: 0,
        cacheHits: 0,
        tokens: 0,
      });
    }
    const bucket = breakdownMap.get(key);
    bucket.calls += 1;
    if (c.ok !== false) bucket.okCalls += 1;
    else bucket.failedCalls += 1;
    if (c.cache_hit) bucket.cacheHits += 1;
    bucket.tokens += tok;
  }

  for (const row of eventErrRows) {
    addErr(`event:${row.type}`, Number(row.count || 0));
  }

  const totalCalls = llmRows.length;
  const totalTokens = promptTokens + completionTokens;
  const cacheHitRate = totalCalls > 0 ? Number((cacheHits / totalCalls).toFixed(4)) : 0;

  // Estimate cost units saved vs smart-tier-only baseline (fast tier ~0.25x cost/token, cache = 0)
  const avgTokensPerNonCached = nonCachedCalls > 0 ? (fastTokens + smartTokens) / nonCachedCalls : 0;
  const baselineTokenUnits = smartTokens + fastTokens + cacheHits * avgTokensPerNonCached;
  const actualCostUnits = smartTokens + fastTokens * 0.25;
  const estimatedCostSavedPct =
    baselineTokenUnits > 0
      ? Number(Math.max(0, ((baselineTokenUnits - actualCostUnits) / baselineTokenUnits) * 100).toFixed(1))
      : 0;

  const keyPoolStatus = typeof keyPool?.getStatus === 'function' ? keyPool.getStatus() : {};
  let poolCooldownCount = 0;
  for (const entries of Object.values(keyPoolStatus)) {
    for (const e of entries) poolCooldownCount += Number(e.cooldownCount || 0);
  }

  const mem = process.memoryUsage();
  const queue = typeof queueStatus === 'function' ? queueStatus() : queueStatus || {};
  const breakers = typeof circuitBreakers === 'function' ? circuitBreakers(now) : circuitBreakers || {};

  return {
    timestamp: new Date(now()).toISOString(),
    runs: {
      total: runsRows.length,
      byStatus: statusCounts,
      successRate,
      durationP50Ms: percentile(durationsMs, 50),
      durationP95Ms: percentile(durationsMs, 95),
      perDay: runsPerDay,
      recent: runsRows.slice(0, 15).map((r) => ({
        id: r.id,
        status: r.status,
        mode: r.mode,
        createdAt: r.created_at,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
      })),
    },
    llm: {
      totalCalls,
      cacheHits,
      cacheHitRate,
      promptTokens,
      completionTokens,
      totalTokens,
      rateLimit429Count: Math.max(rateLimit429Count, poolCooldownCount),
      estimatedCostSavedPct,
      fastTierTokens: fastTokens,
      smartTierTokens: smartTokens,
      byProviderModelKey: Array.from(breakdownMap.values()).sort((a, b) => b.calls - a.calls),
    },
    health: {
      circuitBreakers: breakers,
      keyPool: keyPoolStatus,
    },
    queue: {
      activeCount: queue.activeCount ?? 0,
      queuedCount: queue.queuedCount ?? 0,
      maxConcurrentRuns: queue.maxConcurrentRuns ?? 1,
      activeRunIds: queue.activeRunIds || [],
      queuedRunIds: queue.queuedRunIds || [],
    },
    browser: {
      activeContextsEstimate: queue.activeCount ?? 0,
      maxConcurrentRuns: queue.maxConcurrentRuns ?? 1,
      executorConcurrency: 2,
      processRssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
      heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
      uptimeSec: Math.round(process.uptime()),
    },
    errorsByType,
  };
}

function escLabel(val) {
  return String(val ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Render Prometheus text exposition metrics from Ops summary.
 */
export async function getPrometheusMetrics(options = {}) {
  const s = options.summary || (await getOpsSummary(options));
  const lines = [
    '# HELP phage_runs_total Total QA runs by status',
    '# TYPE phage_runs_total gauge',
    ...Object.entries(s.runs.byStatus).map(
      ([status, count]) => `phage_runs_total{status="${escLabel(status)}"} ${count}`,
    ),
    '# HELP phage_run_success_rate Fraction of completed runs that succeeded',
    '# TYPE phage_run_success_rate gauge',
    `phage_run_success_rate ${s.runs.successRate}`,
    '# HELP phage_run_duration_ms Run duration percentiles in milliseconds',
    '# TYPE phage_run_duration_ms gauge',
    `phage_run_duration_ms{quantile="0.5"} ${s.runs.durationP50Ms}`,
    `phage_run_duration_ms{quantile="0.95"} ${s.runs.durationP95Ms}`,
    '# HELP phage_queue_active Active runs in queue',
    '# TYPE phage_queue_active gauge',
    `phage_queue_active ${s.queue.activeCount}`,
    '# HELP phage_queue_queued Waiting runs in queue',
    '# TYPE phage_queue_queued gauge',
    `phage_queue_queued ${s.queue.queuedCount}`,
    '# HELP phage_llm_calls_total LLM calls by provider, model, and key alias',
    '# TYPE phage_llm_calls_total counter',
    ...s.llm.byProviderModelKey.map(
      (b) =>
        `phage_llm_calls_total{provider="${escLabel(b.provider)}",model="${escLabel(b.model)}",key_alias="${escLabel(b.keyAlias)}"} ${b.calls}`,
    ),
    '# HELP phage_llm_tokens_total Total LLM tokens processed',
    '# TYPE phage_llm_tokens_total counter',
    `phage_llm_tokens_total ${s.llm.totalTokens}`,
    '# HELP phage_llm_cache_hits_total Cached LLM responses',
    '# TYPE phage_llm_cache_hits_total counter',
    `phage_llm_cache_hits_total ${s.llm.cacheHits}`,
    '# HELP phage_llm_429_total Rate limit 429 occurrences observed',
    '# TYPE phage_llm_429_total counter',
    `phage_llm_429_total ${s.llm.rateLimit429Count}`,
    '# HELP phage_circuit_breaker_open Whether provider circuit breaker is open (1=open, 0=closed)',
    '# TYPE phage_circuit_breaker_open gauge',
    ...Object.entries(s.health.circuitBreakers || {}).map(
      ([provider, st]) =>
        `phage_circuit_breaker_open{provider="${escLabel(provider)}"} ${st.open ? 1 : 0}`,
    ),
    '# HELP phage_process_rss_bytes Node.js process RSS memory in bytes',
    '# TYPE phage_process_rss_bytes gauge',
    `phage_process_rss_bytes ${Math.round(s.browser.processRssMb * 1024 * 1024)}`,
  ];
  return `${lines.join('\n')}\n`;
}
