import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emit, resetEventState } from '../src/orchestrator/events.js';
import { broadcast, handleSse, resetSseState } from '../src/server/sse.js';

const RUN_ID = '11111111-1111-4111-8111-111111111111';

function createMockReq(query = {}) {
  const emitter = new EventEmitter();
  emitter.params = { id: RUN_ID };
  emitter.query = query;
  emitter.headers = {};
  return emitter;
}

function createMockRes() {
  const emitter = new EventEmitter();
  const headers = {};
  const chunks = [];
  emitter.statusCode = 200;
  emitter.writableEnded = false;
  emitter.status = vi.fn((code) => {
    emitter.statusCode = code;
    return emitter;
  });
  emitter.setHeader = vi.fn((k, v) => {
    headers[k.toLowerCase()] = v;
  });
  emitter.flushHeaders = vi.fn();
  emitter.write = vi.fn((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  emitter.json = vi.fn((body) => {
    emitter.jsonBody = body;
    return emitter;
  });
  emitter.end = vi.fn(() => {
    emitter.writableEnded = true;
  });
  emitter.headers = headers;
  emitter.chunks = chunks;
  return emitter;
}

function createSseDb(pastRows = []) {
  return {
    query: vi.fn(async (sql, params = []) => {
      if (sql.includes('FROM runs WHERE id')) {
        return { rows: [{ id: RUN_ID, status: 'running' }] };
      }
      if (sql.includes('MAX(seq)')) {
        const maxSeq = pastRows.reduce((m, r) => Math.max(m, r.seq), 0);
        return { rows: [{ max_seq: maxSeq }] };
      }
      if (sql.includes('FROM agent_events')) {
        const since = params[1] ?? 0;
        return { rows: pastRows.filter((r) => r.seq > since) };
      }
      if (sql.includes('INSERT INTO agent_events')) {
        const [runId, seq, type, role, payloadJson] = params;
        const row = {
          id: seq,
          run_id: runId,
          seq,
          ts: new Date('2026-12-07T12:00:00.000Z'),
          type,
          role,
          payload: JSON.parse(payloadJson),
        };
        pastRows.push(row);
        return { rows: [row] };
      }
      return { rows: [] };
    }),
  };
}

describe('server/sse', () => {
  afterEach(() => {
    vi.useRealTimers();
    resetSseState();
    resetEventState();
  });

  it('replays missed events from DB since ?since=seq, streams live events, and sends heartbeats', async () => {
    vi.useFakeTimers();
    const pastRows = [
      { id: 1, run_id: RUN_ID, seq: 1, ts: '2026-12-07T12:00:00.000Z', type: 'status', role: 'orchestrator', payload: { s: 1 } },
      { id: 2, run_id: RUN_ID, seq: 2, ts: '2026-12-07T12:00:01.000Z', type: 'action', role: 'executor', payload: { s: 2 } },
    ];
    const db = createSseDb(pastRows);
    const req = createMockReq({ since: '1' });
    const res = createMockRes();

    await handleSse(req, res, { db, heartbeatMs: 15_000 });

    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.chunks.join('')).not.toContain('"seq":1');
    expect(res.chunks.join('')).toContain('"seq":2');

    await emit(RUN_ID, { type: 'observation', role: 'explorer', payload: { title: 'Home' } }, { db });
    expect(res.chunks.join('')).toContain('"seq":3');

    broadcast(RUN_ID, { id: 4, runId: RUN_ID, seq: 4, type: 'done', role: 'orchestrator', payload: {} });
    expect(res.chunks.join('')).toContain('"seq":4');

    vi.advanceTimersByTime(15_000);
    expect(res.chunks.join('')).toContain('event: heartbeat');

    req.emit('close');
    broadcast(RUN_ID, { id: 5, runId: RUN_ID, seq: 5, type: 'status', role: 'orchestrator', payload: {} });
    expect(res.chunks.join('')).not.toContain('"seq":5');
  });

  it('returns 404 when run does not exist', async () => {
    const db = { query: vi.fn(async () => ({ rows: [] })) };
    const req = createMockReq();
    const res = createMockRes();

    await handleSse(req, res, { db });
    expect(res.statusCode).toBe(404);
    expect(res.jsonBody).toEqual({ error: 'Run not found' });
  });
});
