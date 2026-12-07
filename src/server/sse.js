import { getPool } from '../db/pool.js';
import { getRun, listEvents } from '../db/repo.js';
import { subscribe } from '../orchestrator/events.js';

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DEFAULT_HEARTBEAT_MS = 15_000;

/** @type {Map<string, Set<(event: any) => void>>} */
const clientsByRun = new Map();

function normalizeEvent(row) {
  const tsSource = row.ts ? new Date(row.ts) : new Date();
  return {
    id: row.id ?? null,
    runId: row.runId || row.run_id,
    seq: Number(row.seq),
    ts: tsSource.toISOString(),
    type: row.type,
    role: row.role ?? null,
    payload: row.payload ?? {},
  };
}

function formatSseData(event) {
  return `id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;
}

function parseSinceSeq(req) {
  const raw = req.query?.since ?? req.headers?.['last-event-id'];
  if (raw === undefined || raw === null || raw === '') return 0;
  const num = Number.parseInt(String(raw), 10);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

/**
 * Push a normalized event to all direct SSE clients registered for a run.
 * @param {string} runId
 * @param {any} event
 */
export function broadcast(runId, event) {
  const clients = clientsByRun.get(runId);
  if (!clients || clients.size === 0) return;
  const normalized = normalizeEvent(event);
  for (const send of [...clients]) {
    send(normalized);
  }
}

/**
 * Express SSE endpoint: GET /api/runs/:id/events?since=<seq>
 * Replays missed events from Postgres and streams live events with 15s heartbeats.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {{ db?: unknown, heartbeatMs?: number }} [deps]
 */
export async function handleSse(req, res, deps = {}) {
  const db = deps.db || getPool();
  const heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const runId = req.params?.id;

  if (!runId || !UUID_RE.test(runId)) {
    return res.status(400).json({ error: 'Invalid run id' });
  }

  const run = await getRun(runId, db);
  if (!run) {
    return res.status(404).json({ error: 'Run not found' });
  }

  const sinceSeq = parseSinceSeq(req);
  let lastSentSeq = sinceSeq;
  let replaying = true;
  let closed = false;
  const buffered = [];

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  function writeEvent(rawEvent) {
    if (closed || res.writableEnded) return;
    const evt = normalizeEvent(rawEvent);
    if (evt.seq <= lastSentSeq) return;
    lastSentSeq = evt.seq;
    res.write(formatSseData(evt));
  }

  function onLiveEvent(evt) {
    if (closed) return;
    if (replaying) {
      buffered.push(evt);
      return;
    }
    writeEvent(evt);
  }

  let runClients = clientsByRun.get(runId);
  if (!runClients) {
    runClients = new Set();
    clientsByRun.set(runId, runClients);
  }
  runClients.add(onLiveEvent);
  const unsubscribe = subscribe(runId, onLiveEvent);

  const heartbeatTimer = setInterval(() => {
    if (closed || res.writableEnded) return;
    res.write(`event: heartbeat\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
  }, heartbeatMs);
  heartbeatTimer.unref?.();

  function cleanup() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeatTimer);
    unsubscribe();
    const set = clientsByRun.get(runId);
    if (set) {
      set.delete(onLiveEvent);
      if (set.size === 0) clientsByRun.delete(runId);
    }
  }

  req.on('close', cleanup);
  res.on('close', cleanup);

  try {
    const pastEvents = await listEvents(runId, { sinceSeq }, db);
    if (closed) return;
    for (const row of pastEvents) {
      writeEvent(row);
    }
    replaying = false;
    for (const evt of buffered) {
      writeEvent(evt);
    }
    buffered.length = 0;
  } catch (err) {
    cleanup();
    if (!res.writableEnded) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: 'Failed to replay events' })}\n\n`);
      res.end();
    }
    throw err;
  }
}

export function resetSseState() {
  clientsByRun.clear();
}
