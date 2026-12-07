import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetEventState } from '../src/orchestrator/events.js';
import {
  executeRun,
  getPendingAsk,
  resetRunState,
  submitUserAnswer,
  triggerTestAsk,
} from '../src/orchestrator/run.js';
import { isValidTransition, STATES } from '../src/orchestrator/states.js';

const RUN_ID = '22222222-2222-4222-8222-222222222222';

function createRunDb(initialRun = { id: RUN_ID, url: 'https://example.test', status: 'queued', config: {} }) {
  const run = { ...initialRun };
  const events = [];
  const artifacts = [];
  return {
    run,
    events,
    artifacts,
    query: vi.fn(async (sql, params = []) => {
      if (sql.includes('FROM runs WHERE id')) {
        return { rows: [{ ...run }] };
      }
      if (sql.startsWith('UPDATE runs SET')) {
        const idxMap = ['status', 'started_at', 'finished_at', 'summary'];
        for (const col of idxMap) {
          const m = sql.match(new RegExp(`${col} = \\$(\\d+)`));
          if (m) {
            const val = params[Number(m[1]) - 1];
            run[col] = col === 'summary' && typeof val === 'string' ? JSON.parse(val) : val;
          }
        }
        return { rows: [{ ...run }] };
      }
      if (sql.includes('MAX(seq)')) {
        return { rows: [{ max_seq: events.length }] };
      }
      if (sql.includes('INSERT INTO agent_events')) {
        const [, seq, type, role, payloadJson] = params;
        const row = { id: seq, run_id: RUN_ID, seq, ts: new Date(), type, role, payload: JSON.parse(payloadJson) };
        events.push(row);
        return { rows: [row] };
      }
      if (sql.includes('INSERT INTO artifacts')) {
        const row = { id: 'art-1', run_id: RUN_ID, kind: params[1], path: params[3], bytes: params[4] };
        artifacts.push(row);
        return { rows: [row] };
      }
      return { rows: [] };
    }),
  };
}

describe('orchestrator/states & run', () => {
  afterEach(() => {
    resetRunState();
    resetEventState();
  });

  it('validates allowed state transitions', () => {
    expect(isValidTransition(STATES.QUEUED, STATES.INTAKE)).toBe(true);
    expect(isValidTransition(STATES.DONE, STATES.EXPLORE)).toBe(false);
  });

  it('executes placeholder pipeline, stores screenshot artifact, and finishes done', async () => {
    const db = createRunDb();
    const res = await executeRun(RUN_ID, {
      db,
      inspectPage: async () => ({
        title: 'Example Domain',
        finalUrl: 'https://example.test/',
        snapshotExcerpt: '- heading "Example Domain"',
        screenshotRelativePath: `${RUN_ID}/screenshot-1.png`,
        screenshotBytes: 512,
      }),
    });

    expect(res.status).toBe('done');
    expect(db.run.status).toBe('done');
    expect(db.artifacts).toHaveLength(1);
    expect(db.events.map((e) => e.type)).toEqual([
      'status',
      'intent',
      'action',
      'observation',
      'status',
      'status',
      'done',
    ]);
    expect(db.events[3].payload.screenshotUrl).toBe('/api/artifacts/art-1');
  });

  it('supports ask_user pause/resume and redacts credential answers', async () => {
    const db = createRunDb({ id: RUN_ID, url: 'https://example.test', status: 'done', config: {} });
    const triggered = await triggerTestAsk(
      RUN_ID,
      { kind: 'credentials', role: 'user', question: 'Login?', fields: ['username', 'password'] },
      { db },
    );
    expect(triggered.pendingAsk.kind).toBe('credentials');
    expect(db.run.status).toBe('waiting_user');
    expect(getPendingAsk(RUN_ID)).not.toBeNull();

    const ans = await submitUserAnswer(
      RUN_ID,
      { username: 'alice', password: 'SuperSecretPassword!' },
      { db },
    );
    expect(ans.ok).toBe(true);
    expect(db.run.status).toBe('done');
    expect(db.events[1].payload.runStatus).toBe('done');
    expect(JSON.stringify(db.events)).not.toContain('SuperSecretPassword!');
    expect(JSON.stringify(db.events)).not.toContain('alice');
  });

  it('handles cancellation via AbortSignal', async () => {
    const db = createRunDb();
    const controller = new AbortController();
    controller.abort();

    const res = await executeRun(RUN_ID, { db, signal: controller.signal });
    expect(res.status).toBe('cancelled');
    expect(db.run.status).toBe('cancelled');
  });
});
