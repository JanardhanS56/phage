import { getPool } from '../db/pool.js';
import { redact } from '../db/redact.js';
import { getMaxEventSeq, insertEvent } from '../db/repo.js';
import { logger } from '../logger.js';

/** @type {Map<string, Set<(event: any) => void>>} */
const subscribers = new Map();

/** @type {Map<string, number>} */
const seqCounters = new Map();

/** @type {Map<string, Promise<unknown>>} */
const runChains = new Map();

function enqueueForRun(runId, task) {
  const prev = runChains.get(runId) || Promise.resolve();
  const next = prev.then(task, task);
  runChains.set(runId, next);
  next.finally(() => {
    if (runChains.get(runId) === next) {
      runChains.delete(runId);
    }
  });
  return next;
}

function notifySubscribers(runId, event) {
  const listeners = subscribers.get(runId);
  if (!listeners || listeners.size === 0) return;

  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch (err) {
      logger.warn('SSE/event subscriber threw', { runId, error: err });
    }
  }
}

/**
 * Subscribe to live events for a run. Returns an unsubscribe function.
 * @param {string} runId
 * @param {(event: {
 *   id: string | number | null,
 *   runId: string,
 *   seq: number,
 *   ts: string,
 *   type: string,
 *   role: string | null,
 *   payload: unknown
 * }) => void} listener
 * @returns {() => void}
 */
export function subscribe(runId, listener) {
  if (!runId) throw new TypeError('runId is required');
  if (typeof listener !== 'function') {
    throw new TypeError('listener must be a function');
  }

  let set = subscribers.get(runId);
  if (!set) {
    set = new Set();
    subscribers.set(runId, set);
  }
  set.add(listener);

  return () => {
    const current = subscribers.get(runId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      subscribers.delete(runId);
    }
  };
}

/**
 * Assign a monotonic sequence number, redact payload, persist to agent_events,
 * and push to active subscribers.
 * @param {string} runId
 * @param {{ type: string, role?: string | null, payload?: unknown }} event
 * @param {{ db?: unknown }} [options]
 */
export function emit(runId, event, { db = getPool() } = {}) {
  if (!runId) throw new TypeError('runId is required');
  if (!event || !event.type) throw new TypeError('event.type is required');

  const type = String(event.type);
  const role = event.role ? String(event.role) : null;
  const safePayload = redact(event.payload ?? {});

  return enqueueForRun(runId, async () => {
    let currentSeq = seqCounters.get(runId);
    if (currentSeq === undefined) {
      currentSeq = await getMaxEventSeq(runId, db);
    }
    const seq = currentSeq + 1;
    seqCounters.set(runId, seq);

    const row = await insertEvent(
      { runId, seq, type, role, payload: safePayload },
      db,
    );

    const tsSource = row?.ts ? new Date(row.ts) : new Date();
    const emitted = {
      id: row?.id ?? null,
      runId,
      seq,
      ts: tsSource.toISOString(),
      type,
      role,
      payload: row?.payload ?? safePayload,
    };

    notifySubscribers(runId, emitted);
    return emitted;
  });
}

/**
 * Clear cached sequence counters and subscribers (for tests).
 * @param {string} [runId]
 */
export function resetEventState(runId) {
  if (runId) {
    subscribers.delete(runId);
    seqCounters.delete(runId);
    runChains.delete(runId);
    return;
  }
  subscribers.clear();
  seqCounters.clear();
  runChains.clear();
}
