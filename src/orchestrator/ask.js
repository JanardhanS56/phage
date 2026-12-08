import { bindVaultRedaction, createVault } from '../browser/vault.js';
import { getConfig } from '../config.js';
import { getPool } from '../db/pool.js';
import { redact } from '../db/redact.js';
import { getRun, updateRun } from '../db/repo.js';
import { emit } from './events.js';

/** @type {Map<string, {
 *   kind: string,
 *   role: string,
 *   question: string,
 *   fields: string[],
 *   previousStatus: string,
 *   vault?: ReturnType<typeof createVault>,
 *   resolve?: (val: unknown) => void,
 *   reject?: (err: Error) => void,
 *   timer?: NodeJS.Timeout,
 *   testOnly?: boolean
 * }>} */
const pendingAsks = new Map();

/** @type {Map<string, { vault: ReturnType<typeof createVault>, unbind: () => void }>} */
const runVaults = new Map();

function createAbortError(message = 'Run cancelled') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

/**
 * Register or retrieve the in-memory credential vault for a run, bound to global redaction.
 */
export function registerRunVault(runId, vault = createVault()) {
  const existing = runVaults.get(runId);
  if (existing && existing.vault === vault) return vault;
  if (existing) existing.unbind();
  const unbind = bindVaultRedaction(vault);
  runVaults.set(runId, { vault, unbind });
  return vault;
}

export function getRunVault(runId) {
  return runVaults.get(runId)?.vault || null;
}

export function clearRunVault(runId) {
  const entry = runVaults.get(runId);
  if (!entry) return;
  entry.vault.clear();
  entry.unbind();
  runVaults.delete(runId);
}

export function getPendingAsk(runId) {
  const entry = pendingAsks.get(runId);
  if (!entry) return null;
  return {
    kind: entry.kind,
    role: entry.role,
    question: entry.question,
    fields: entry.fields,
  };
}

function normalizeAskArgs(runIdOrObj, promptOrOpts, maybeRuntimeOpts) {
  if (runIdOrObj && typeof runIdOrObj === 'object') {
    const { runId, kind = 'info', role = 'orchestrator', question, fields = ['response'] } =
      runIdOrObj;
    return { runId, kind, role, question, fields, runtimeOpts: promptOrOpts || {} };
  }
  const { kind = 'info', role = 'orchestrator', question, fields = ['response'] } =
    promptOrOpts || {};
  return {
    runId: runIdOrObj,
    kind,
    role,
    question,
    fields,
    runtimeOpts: maybeRuntimeOpts || {},
  };
}

/**
 * Pause a run (status waiting_user), emit ask_user event, and await POST /api/runs/:id/answer
 * up to ASK_USER_TIMEOUT_MS. Credential answers go strictly into the run's in-memory vault.
 */
export async function askUser(runIdOrObj, promptOrOpts = {}, maybeRuntimeOpts = {}) {
  const { runId, kind, role, question, fields, runtimeOpts } = normalizeAskArgs(
    runIdOrObj,
    promptOrOpts,
    maybeRuntimeOpts,
  );
  const { signal, db = getPool(), timeoutMs, vault } = runtimeOpts;

  throwIfAborted(signal);
  const cfg = getConfig();
  const waitMs = timeoutMs ?? cfg.askUserTimeoutMs;
  if (vault && runId) {
    registerRunVault(runId, vault);
  }

  await updateRun(runId, { status: 'waiting_user' }, db);
  await emit(runId, { type: 'ask_user', role, payload: { kind, question, fields } }, { db });

  return new Promise((resolve, reject) => {
    const entry = {
      kind,
      role,
      question,
      fields,
      previousStatus: 'running',
      vault: vault || getRunVault(runId) || undefined,
      resolve,
      reject,
      timer: null,
    };

    const cleanup = () => {
      if (entry.timer) clearTimeout(entry.timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      pendingAsks.delete(runId);
    };

    const onAbort = () => {
      cleanup();
      reject(createAbortError());
    };

    entry.resolve = (val) => {
      cleanup();
      resolve(val);
    };
    entry.reject = (err) => {
      cleanup();
      reject(err);
    };

    entry.timer = setTimeout(() => {
      entry.reject(new Error('Timed out waiting for user answer'));
    }, waitMs);
    entry.timer.unref?.();

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    pendingAsks.set(runId, entry);
  });
}

/**
 * Emit a test ask_user prompt (used to verify modal + answer flow).
 */
export async function triggerTestAsk(
  runId,
  {
    kind = 'info',
    role = 'orchestrator',
    question = 'Test prompt: enter a note to confirm ask_user works.',
    fields = ['note'],
  } = {},
  { db = getPool() } = {},
) {
  const run = await getRun(runId, db);
  if (!run) return null;

  const previousStatus =
    run.status === 'waiting_user'
      ? pendingAsks.get(runId)?.previousStatus || 'done'
      : run.status;

  pendingAsks.set(runId, {
    kind,
    role,
    question,
    fields,
    previousStatus,
    testOnly: true,
  });

  await updateRun(runId, { status: 'waiting_user' }, db);
  const event = await emit(
    runId,
    { type: 'ask_user', role, payload: { kind, question, fields, test: true } },
    { db },
  );
  return { event, pendingAsk: getPendingAsk(runId) };
}

/**
 * Deliver a user answer to a waiting run. Credential answers go into the in-memory vault only
 * and are never persisted to agent_events or logs.
 */
export async function submitUserAnswer(runId, answers, { db = getPool() } = {}) {
  const entry = pendingAsks.get(runId);
  const run = await getRun(runId, db);
  if (!run) return { ok: false, status: 404, error: 'Run not found' };
  if (!entry && run.status !== 'waiting_user') {
    return { ok: false, status: 409, error: 'Run is not waiting for user input' };
  }

  const kind = entry?.kind || 'info';
  const role = entry?.role || 'user';
  const nextStatus = entry?.testOnly ? entry.previousStatus : 'running';
  const secretValues =
    kind === 'credentials' && answers && typeof answers === 'object'
      ? Object.values(answers).map((v) => String(v))
      : [];

  const isSkippedCreds =
    kind === 'credentials' &&
    answers &&
    typeof answers === 'object' &&
    (answers.skip === true ||
      Object.entries(answers).every(([k, v]) => k === 'skip' || !String(v ?? '').trim()));

  let resolvedPayload = isSkippedCreds ? null : answers;
  if (kind === 'credentials' && !isSkippedCreds && answers && typeof answers === 'object') {
    const vault = entry?.vault || getRunVault(runId) || registerRunVault(runId);
    vault.set(role, answers);
    const placeholders = {};
    for (const k of Object.keys(answers)) {
      placeholders[k] = `{{cred.${role}.${k}}}`;
    }
    resolvedPayload = {
      redacted: true,
      role,
      fields: Object.keys(answers),
      placeholders,
    };
  }

  const safeSummary =
    kind === 'credentials'
      ? { kind, role, answered: !isSkippedCreds, skipped: isSkippedCreds, redacted: true }
      : redact({ kind, answered: true, answers }, secretValues);

  await updateRun(runId, { status: nextStatus }, db);
  await emit(
    runId,
    {
      type: 'status',
      role: 'orchestrator',
      payload: { state: 'ANSWERED', runStatus: nextStatus, ...safeSummary },
    },
    { db },
  );

  if (entry?.resolve) {
    entry.resolve(resolvedPayload);
  } else {
    pendingAsks.delete(runId);
  }

  return { ok: true, status: 200, runStatus: nextStatus };
}

export function resetAskState() {
  for (const entry of pendingAsks.values()) {
    if (entry.timer) clearTimeout(entry.timer);
  }
  pendingAsks.clear();
  for (const runId of [...runVaults.keys()]) {
    clearRunVault(runId);
  }
}
