import { getPool } from '../db/pool.js';
import { redact } from '../db/redact.js';
import {
  getRun,
  listEvents,
  listFindings,
  listLlmCalls,
  listResultsForRun,
} from '../db/repo.js';

const PIPELINE_STATES = new Set([
  'INTAKE',
  'AUTH',
  'EXPLORE',
  'PLAN',
  'EXECUTE',
  'TRIAGE',
  'REPORT',
  'DONE',
  'FAILED',
  'CANCELLED',
  'WAITING_USER',
]);

function computeStateTimings(events = [], run = {}) {
  const transitions = events
    .filter((e) => e.type === 'status' && PIPELINE_STATES.has(e.payload?.state))
    .map((e) => ({
      state: e.payload.state,
      tsMs: new Date(e.ts).getTime(),
    }))
    .filter((x) => Number.isFinite(x.tsMs));

  const timings = {};
  for (let i = 0; i < transitions.length; i += 1) {
    const curr = transitions[i];
    const nextMs =
      i + 1 < transitions.length
        ? transitions[i + 1].tsMs
        : run.finished_at
          ? new Date(run.finished_at).getTime()
          : null;
    if (nextMs !== null && Number.isFinite(nextMs) && nextMs >= curr.tsMs) {
      timings[curr.state] = (timings[curr.state] || 0) + (nextMs - curr.tsMs);
    }
  }
  return timings;
}

/**
 * Assemble a redacted diagnostics bundle for a single run:
 * timings per state, LLM summary, heals, errors, and last events.
 */
export async function getRunDiagnostics(runId, { db = getPool() } = {}) {
  const run = await getRun(runId, db);
  if (!run) return null;

  const [events, llmCalls, results, findings] = await Promise.all([
    listEvents(runId, { sinceSeq: 0 }, db),
    listLlmCalls(runId, db),
    listResultsForRun(runId, db),
    listFindings(runId, db),
  ]);

  const timingsPerState = computeStateTimings(events, run);

  let totalTokens = 0;
  let cacheHits = 0;
  let failedCalls = 0;
  const llmSummaryCalls = llmCalls.map((c) => {
    const pt = Number(c.prompt_tokens ?? 0);
    const ct = Number(c.completion_tokens ?? 0);
    totalTokens += pt + ct;
    if (c.cache_hit) cacheHits += 1;
    if (c.ok === false) failedCalls += 1;
    return {
      role: c.role,
      tier: c.tier,
      provider: c.provider,
      model: c.model,
      keyAlias: c.key_alias,
      ok: c.ok,
      cacheHit: Boolean(c.cache_hit),
      latencyMs: c.latency_ms,
      tokens: pt + ct,
      error: c.error || null,
    };
  });

  const healEvents = events
    .filter((e) => e.type === 'heal')
    .map((e) => ({ seq: e.seq, ts: e.ts, ...e.payload }));
  const totalResultHeals = results.reduce((sum, r) => sum + Number(r.heals || 0), 0);

  const errors = [];
  for (const c of llmCalls) {
    if (c.ok === false && c.error) {
      errors.push({
        source: 'llm_call',
        ts: c.created_at || null,
        role: c.role,
        provider: c.provider,
        model: c.model,
        keyAlias: c.key_alias,
        message: c.error,
      });
    }
  }
  for (const e of events) {
    if (e.type === 'error' || e.type === 'warning' || e.type === 'test_fail') {
      errors.push({
        source: `event:${e.type}`,
        seq: e.seq,
        ts: e.ts,
        role: e.role,
        message: e.payload?.error || e.payload?.message || e.payload?.reason || JSON.stringify(e.payload),
      });
    }
  }

  return redact({
    generatedAt: new Date().toISOString(),
    run: {
      id: run.id,
      url: run.url,
      mode: run.mode,
      status: run.status,
      replayOf: run.replay_of || null,
      createdAt: run.created_at || null,
      startedAt: run.started_at || null,
      finishedAt: run.finished_at || null,
      summary: run.summary || null,
    },
    timingsPerState,
    llmSummary: {
      totalCalls: llmCalls.length,
      failedCalls,
      cacheHits,
      totalTokens,
      calls: llmSummaryCalls,
    },
    heals: {
      count: Math.max(totalResultHeals, healEvents.length),
      events: healEvents,
    },
    errors,
    findingsCount: findings.length,
    lastEvents: events.slice(-40).map((e) => ({
      seq: e.seq,
      ts: e.ts,
      type: e.type,
      role: e.role,
      payload: e.payload,
    })),
  });
}
