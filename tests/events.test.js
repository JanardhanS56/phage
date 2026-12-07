import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resetVaultValuesProvider,
  setVaultValuesProvider,
} from '../src/db/redact.js';
import { emit, resetEventState, subscribe } from '../src/orchestrator/events.js';

function createEventDb(initialMaxSeq = 0) {
  let maxSeq = initialMaxSeq;
  const rows = [];
  return {
    rows,
    query: vi.fn(async (sql, params = []) => {
      if (sql.includes('MAX(seq)')) {
        return { rows: [{ max_seq: maxSeq }] };
      }
      if (sql.includes('INSERT INTO agent_events')) {
        const [runId, seq, type, role, payloadJson] = params;
        maxSeq = Math.max(maxSeq, seq);
        const row = {
          id: rows.length + 1,
          run_id: runId,
          seq,
          ts: new Date('2026-12-07T12:00:00.000Z'),
          type,
          role,
          payload: JSON.parse(payloadJson),
        };
        rows.push(row);
        return { rows: [row] };
      }
      return { rows: [] };
    }),
  };
}

describe('orchestrator/events', () => {
  afterEach(() => {
    resetEventState();
    resetVaultValuesProvider();
  });

  it('assigns monotonic seq, redacts secrets, persists, and notifies subscribers', async () => {
    setVaultValuesProvider(() => ['TopSecretPass!']);
    const db = createEventDb(2);
    const received = [];
    const unsubscribe = subscribe('run-1', (evt) => received.push(evt));

    const [e1, e2] = await Promise.all([
      emit('run-1', { type: 'status', role: 'orchestrator', payload: { msg: 'TopSecretPass!' } }, { db }),
      emit('run-1', { type: 'action', role: 'executor', payload: { key: 'gsk_1234567890abcdef' } }, { db }),
    ]);

    expect(e1.seq).toBe(3);
    expect(e2.seq).toBe(4);
    expect(e1.payload).toEqual({ msg: '[REDACTED]' });
    expect(e2.payload).toEqual({ key: '[REDACTED]' });
    expect(db.rows).toHaveLength(2);
    expect(received).toHaveLength(2);
    expect(received.map((e) => e.seq)).toEqual([3, 4]);

    unsubscribe();
    await emit('run-1', { type: 'done', payload: { ok: true } }, { db });
    expect(received).toHaveLength(2);
  });

  it('continues past failing subscribers without losing persistence', async () => {
    const db = createEventDb(0);
    const good = vi.fn();
    subscribe('run-2', () => {
      throw new Error('broken listener');
    });
    subscribe('run-2', good);

    const emitted = await emit('run-2', { type: 'intent', payload: { text: 'open' } }, { db });
    expect(emitted.seq).toBe(1);
    expect(good).toHaveBeenCalledTimes(1);
  });
});
