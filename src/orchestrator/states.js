import { getPool } from '../db/pool.js';
import { emit } from './events.js';

export const STATES = Object.freeze({
  QUEUED: 'QUEUED',
  INTAKE: 'INTAKE',
  AUTH: 'AUTH',
  EXPLORE: 'EXPLORE',
  PLAN: 'PLAN',
  EXECUTE: 'EXECUTE',
  TRIAGE: 'TRIAGE',
  REPORT: 'REPORT',
  LEARN: 'LEARN',
  WAITING_USER: 'WAITING_USER',
  DONE: 'DONE',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
});

const TERMINAL = [STATES.DONE, STATES.FAILED, STATES.CANCELLED];

export const ALLOWED_TRANSITIONS = Object.freeze({
  [STATES.QUEUED]: [STATES.INTAKE, STATES.FAILED, STATES.CANCELLED],
  [STATES.INTAKE]: [STATES.AUTH, STATES.EXPLORE, STATES.EXECUTE, STATES.WAITING_USER, ...TERMINAL],
  [STATES.AUTH]: [STATES.EXPLORE, STATES.EXECUTE, STATES.WAITING_USER, ...TERMINAL],
  [STATES.EXPLORE]: [STATES.PLAN, STATES.EXECUTE, STATES.REPORT, STATES.WAITING_USER, ...TERMINAL],
  [STATES.PLAN]: [STATES.EXECUTE, STATES.WAITING_USER, ...TERMINAL],
  [STATES.EXECUTE]: [STATES.TRIAGE, STATES.REPORT, STATES.WAITING_USER, ...TERMINAL],
  [STATES.TRIAGE]: [STATES.REPORT, ...TERMINAL],
  [STATES.REPORT]: [STATES.LEARN, ...TERMINAL],
  [STATES.LEARN]: [...TERMINAL],
  [STATES.WAITING_USER]: [
    STATES.INTAKE,
    STATES.AUTH,
    STATES.EXPLORE,
    STATES.PLAN,
    STATES.EXECUTE,
    ...TERMINAL,
  ],
  [STATES.DONE]: [],
  [STATES.FAILED]: [],
  [STATES.CANCELLED]: [],
});

/**
 * Check if a state machine transition is allowed.
 * @param {string} fromState
 * @param {string} toState
 */
export function isValidTransition(fromState, toState) {
  const allowed = ALLOWED_TRANSITIONS[fromState];
  if (!allowed) return false;
  return allowed.includes(toState);
}

/**
 * Validate (when fromState is provided) and emit a state transition event.
 * @param {string} runId
 * @param {string} nextState
 * @param {{ fromState?: string, role?: string, message?: string, db?: unknown }} [options]
 */
export async function transition(
  runId,
  nextState,
  { fromState, role = 'orchestrator', message = '', db = getPool() } = {},
) {
  if (fromState && !isValidTransition(fromState, nextState)) {
    throw new Error(`Invalid state transition: ${fromState} -> ${nextState}`);
  }
  await emit(
    runId,
    {
      type: 'status',
      role,
      payload: {
        state: nextState,
        ...(message ? { message } : {}),
      },
    },
    { db },
  );
  return nextState;
}
