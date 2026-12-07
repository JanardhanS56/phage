import { getConfig } from '../config.js';
import { getPool } from '../db/pool.js';
import { getRun, updateRun } from '../db/repo.js';
import { logger } from '../logger.js';
import { emit } from '../orchestrator/events.js';
import { executeRun } from '../orchestrator/run.js';

/**
 * Create an isolated in-process run queue respecting maxConcurrentRuns.
 * @param {{
 *   maxConcurrentRuns?: number,
 *   runner?: (runId: string, opts: { signal: AbortSignal, db?: unknown }) => Promise<unknown>,
 *   db?: unknown
 * }} [options]
 */
export function createRunQueue(options = {}) {
  const queue = [];
  /** @type {Map<string, { controller: AbortController, promise: Promise<unknown> }>} */
  const active = new Map();

  function getMaxConcurrent() {
    return options.maxConcurrentRuns ?? getConfig().maxConcurrentRuns;
  }

  function getMaxQueueSize() {
    const val = options.maxQueueSize ?? Number(process.env.MAX_QUEUE_SIZE || 10);
    return Number.isFinite(val) && val > 0 ? val : 10;
  }

  function getDb(overrideDb) {
    return overrideDb || options.db || getPool();
  }

  function getRunner() {
    return options.runner || executeRun;
  }

  function pump(dbOverride) {
    const maxConcurrent = getMaxConcurrent();
    while (active.size < maxConcurrent && queue.length > 0) {
      const item = queue.shift();
      if (!item) break;
      const { runId, db, config } = item;
      const controller = new AbortController();
      const runner = getRunner();

      const resolvedDb = db || options.db;
      const promise = Promise.resolve()
        .then(() =>
          runner(runId, {
            signal: controller.signal,
            ...(resolvedDb ? { db: resolvedDb } : {}),
            ...(config || options.config ? { config: config || options.config } : {}),
          }),
        )
        .catch((err) => {
          logger.error('Queued run crashed unexpectedly', { runId, error: err });
        })
        .finally(() => {
          active.delete(runId);
          pump(dbOverride);
        });

      active.set(runId, { controller, promise });
    }
  }

  function enqueueRun(runId, { db, config } = {}) {
    if (!runId) throw new TypeError('runId is required');
    if (active.has(runId) || queue.some((item) => item.runId === runId)) {
      return { accepted: true, ...getQueueStatus() };
    }
    const maxQueue = getMaxQueueSize();
    if (active.size >= getMaxConcurrent() && queue.length >= maxQueue) {
      return {
        accepted: false,
        maxQueueSize: maxQueue,
        ...getQueueStatus(),
        error: `Run queue is full (${active.size} active, ${queue.length} queued; limit ${maxQueue}). Please wait and try again.`,
      };
    }
    queue.push({ runId, db, config });
    pump(db);
    return { accepted: true, ...getQueueStatus() };
  }

  async function cancelRun(runId, { db } = {}) {
    const resolvedDb = getDb(db);
    const queuedIdx = queue.findIndex((item) => item.runId === runId);
    if (queuedIdx !== -1) {
      queue.splice(queuedIdx, 1);
      const updated = await updateRun(
        runId,
        { status: 'cancelled', finishedAt: new Date() },
        resolvedDb,
      );
      await emit(
        runId,
        { type: 'status', role: 'orchestrator', payload: { state: 'CANCELLED', message: 'Removed from queue' } },
        { db: resolvedDb },
      );
      await emit(
        runId,
        { type: 'done', role: 'orchestrator', payload: { status: 'cancelled' } },
        { db: resolvedDb },
      );
      return { ok: true, status: 200, where: 'queued', run: updated };
    }

    const activeEntry = active.get(runId);
    if (activeEntry) {
      activeEntry.controller.abort();
      return { ok: true, status: 200, where: 'active' };
    }

    const run = await getRun(runId, resolvedDb);
    if (!run) {
      return { ok: false, status: 404, error: 'Run not found' };
    }
    if (['done', 'failed', 'cancelled'].includes(run.status)) {
      return { ok: false, status: 409, error: `Run is already ${run.status}` };
    }

    const updated = await updateRun(
      runId,
      { status: 'cancelled', finishedAt: new Date() },
      resolvedDb,
    );
    await emit(
      runId,
      { type: 'done', role: 'orchestrator', payload: { status: 'cancelled' } },
      { db: resolvedDb },
    );
    return { ok: true, status: 200, where: 'db', run: updated };
  }

  function getQueueStatus() {
    return {
      maxConcurrentRuns: getMaxConcurrent(),
      activeCount: active.size,
      queuedCount: queue.length,
      activeRunIds: [...active.keys()],
      queuedRunIds: queue.map((item) => item.runId),
    };
  }

  async function drain() {
    while (active.size > 0 || queue.length > 0) {
      const promises = [...active.values()].map((a) => a.promise);
      if (promises.length === 0) break;
      await Promise.allSettled(promises);
    }
  }

  return { enqueueRun, cancelRun, getQueueStatus, getMaxQueueSize, drain };
}

const defaultQueue = createRunQueue();

export function enqueueRun(runId, opts) {
  return defaultQueue.enqueueRun(runId, opts);
}

export function cancelRun(runId, opts) {
  return defaultQueue.cancelRun(runId, opts);
}

export function getQueueStatus() {
  return defaultQueue.getQueueStatus();
}

export function drainQueue() {
  return defaultQueue.drain();
}
