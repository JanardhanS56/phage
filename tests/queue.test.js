import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetConfig } from '../src/config.js';
import { closePool } from '../src/db/pool.js';
import { resetEventState } from '../src/orchestrator/events.js';
import { createRunQueue } from '../src/server/queue.js';

function createDeferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('server/queue', () => {
  const originalDb = process.env.DATABASE_URL;

  afterEach(async () => {
    resetConfig();
    await closePool();
    if (originalDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDb;
  });

  it('enforces MAX_CONCURRENT_RUNS and runs queued items FIFO without requiring DB', async () => {
    delete process.env.DATABASE_URL;
    resetConfig();
    const started = [];
    const gates = {
      r1: createDeferred(),
      r2: createDeferred(),
      r3: createDeferred(),
    };

    const q = createRunQueue({
      maxConcurrentRuns: 1,
      runner: async (runId) => {
        started.push(runId);
        await gates[runId].promise;
      },
    });

    q.enqueueRun('r1');
    q.enqueueRun('r2');
    q.enqueueRun('r3');

    await Promise.resolve();
    expect(started).toEqual(['r1']);
    expect(q.getQueueStatus()).toEqual({
      maxConcurrentRuns: 1,
      activeCount: 1,
      queuedCount: 2,
      activeRunIds: ['r1'],
      queuedRunIds: ['r2', 'r3'],
    });

    gates.r1.resolve();
    await new Promise((r) => setTimeout(r, 15));
    expect(started).toEqual(['r1', 'r2']);

    gates.r2.resolve();
    gates.r3.resolve();
    await q.drain();
    expect(started).toEqual(['r1', 'r2', 'r3']);
    expect(q.getQueueStatus().activeCount).toBe(0);
    expect(q.getQueueStatus().queuedCount).toBe(0);
  });

  it('cancels queued and active runs cleanly', async () => {
    resetEventState();
    const d1 = createDeferred();
    let aborted = false;

    const db = {
      query: vi.fn(async (sql, params = []) => {
        if (sql.includes('MAX(seq)')) return { rows: [{ max_seq: 0 }] };
        if (sql.includes('INSERT INTO agent_events')) {
          return { rows: [{ id: params[1], run_id: params[0], seq: params[1], ts: new Date(), type: params[2], role: params[3], payload: JSON.parse(params[4]) }] };
        }
        return { rows: [{ id: params[params.length - 1], status: 'cancelled' }] };
      }),
    };

    const q = createRunQueue({
      maxConcurrentRuns: 1,
      db,
      runner: async (_runId, { signal }) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          d1.resolve();
        });
        await d1.promise;
      },
    });

    q.enqueueRun('run-active');
    q.enqueueRun('run-queued');

    const cancelQueued = await q.cancelRun('run-queued');
    expect(cancelQueued.ok).toBe(true);
    expect(cancelQueued.where).toBe('queued');
    expect(q.getQueueStatus().queuedRunIds).toEqual([]);

    const cancelActive = await q.cancelRun('run-active');
    expect(cancelActive.ok).toBe(true);
    expect(cancelActive.where).toBe('active');

    await q.drain();
    expect(aborted).toBe(true);
  });
});
