import { getConfig } from '../config.js';

/**
 * Error thrown when a run exceeds its configured LLM call or token budget.
 */
export class BudgetExceeded extends Error {
  /**
   * @param {string} message
   * @param {{ runId: string, kind: 'calls' | 'tokens', used: number, limit: number }} details
   */
  constructor(message, { runId, kind, used, limit }) {
    super(message);
    this.name = 'BudgetExceeded';
    this.code = 'BUDGET_EXCEEDED';
    this.runId = runId;
    this.kind = kind;
    this.used = used;
    this.limit = limit;
  }
}

/** @type {Map<string, { calls: number, promptTokens: number, completionTokens: number, totalTokens: number }>} */
const runUsage = new Map();

function ensureUsage(runId) {
  let entry = runUsage.get(runId);
  if (!entry) {
    entry = { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    runUsage.set(runId, entry);
  }
  return entry;
}

/**
 * Verify that the run has remaining call and token budget; throws BudgetExceeded otherwise.
 * @param {string | null | undefined} runId
 * @param {{ maxCalls?: number, maxTokens?: number }} [limits]
 */
export function checkBudget(runId, limits = {}) {
  if (!runId) {
    return {
      calls: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      remainingCalls: Infinity,
      remainingTokens: Infinity,
    };
  }

  const cfg = getConfig();
  const maxCalls = limits.maxCalls ?? cfg.runLlmCallBudget;
  const maxTokens = limits.maxTokens ?? cfg.runTokenBudget;
  const usage = ensureUsage(String(runId));

  if (usage.calls >= maxCalls) {
    throw new BudgetExceeded(
      `LLM call budget exceeded for run ${runId} (${usage.calls}/${maxCalls})`,
      { runId: String(runId), kind: 'calls', used: usage.calls, limit: maxCalls },
    );
  }
  if (usage.totalTokens >= maxTokens) {
    throw new BudgetExceeded(
      `LLM token budget exceeded for run ${runId} (${usage.totalTokens}/${maxTokens})`,
      { runId: String(runId), kind: 'tokens', used: usage.totalTokens, limit: maxTokens },
    );
  }

  return {
    ...usage,
    remainingCalls: maxCalls - usage.calls,
    remainingTokens: maxTokens - usage.totalTokens,
  };
}

/**
 * Record LLM call and token consumption for a run.
 * @param {string | null | undefined} runId
 * @param {{ promptTokens?: number, completionTokens?: number, calls?: number }} [usage]
 */
export function recordUsage(runId, usage = {}) {
  if (!runId) return null;
  const entry = ensureUsage(String(runId));
  const promptTokens = Math.max(0, Number(usage.promptTokens) || 0);
  const completionTokens = Math.max(0, Number(usage.completionTokens) || 0);
  const calls = Math.max(0, Number(usage.calls ?? 1) || 0);

  entry.calls += calls;
  entry.promptTokens += promptTokens;
  entry.completionTokens += completionTokens;
  entry.totalTokens += promptTokens + completionTokens;
  return { ...entry };
}

/**
 * Return recorded usage for a run.
 * @param {string} runId
 */
export function getRunUsage(runId) {
  return { ...ensureUsage(String(runId)) };
}

/**
 * Clear recorded budget usage (for a single run or all runs, intended for tests).
 * @param {string} [runId]
 */
export function resetBudget(runId) {
  if (runId) {
    runUsage.delete(String(runId));
    return;
  }
  runUsage.clear();
}
