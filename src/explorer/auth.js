import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { ActionSchema, executeAction } from '../browser/actions.js';
import { captureSnapshot } from '../browser/snapshot.js';
import { redact } from '../db/redact.js';
import { loadLlmConfig } from '../llm/providers.js';
import { complete } from '../llm/router.js';
import { askUser } from '../orchestrator/ask.js';
import { emit } from '../orchestrator/events.js';
import { detectLoginWall } from './login-detect.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OPERATOR_PROMPT_PATH = path.resolve(__dirname, '../../prompts/operator.md');

const OperatorTurnSchema = z.object({
  intent: z.string().min(1),
  action: ActionSchema,
});

let cachedOperatorPrompt = null;

function loadOperatorPrompt() {
  if (cachedOperatorPrompt) return cachedOperatorPrompt;
  const raw = fs.readFileSync(OPERATOR_PROMPT_PATH, 'utf8');
  const lines = raw.split(/\r?\n/);
  const verMatch = lines[0]?.match(/^version:\s*(.+)$/i);
  const version = verMatch ? verMatch[1].trim() : '1';
  const body = (verMatch ? lines.slice(1) : lines).join('\n').trim();
  cachedOperatorPrompt = { version, body };
  return cachedOperatorPrompt;
}

async function isAuthenticatedNow(page, loginUrl) {
  const url = page.url();
  const check = await detectLoginWall(page);
  if (!check.hasPasswordField && !check.loginUrl && url !== loginUrl) {
    return true;
  }
  if (!check.hasPasswordField && check.hasLogoutOrProfile) {
    return true;
  }
  return false;
}

/**
 * Authenticate a role via ask_user (credentials -> vault only) + bounded operator loop
 * using the login-flow skill (fast tier first, escalating to smart after failures).
 * On failure, asks again up to maxAttempts (default 2) or continues unauthenticated.
 */
export async function authenticateRole({
  runId,
  page,
  roleContext = null,
  role = 'user',
  vault,
  guards = null,
  askUserFn = askUser,
  db = null,
  llmOptions = {},
  maxAttempts = 2,
  maxStepsPerAttempt = 6,
  signal = null,
}) {
  const prompt = loadOperatorPrompt();
  const llmCfg = llmOptions.llmConfig || loadLlmConfig();
  const escalateAfter = llmCfg.escalation?.operatorToSmartAfterFailures ?? 2;
  const loginUrl = page.url();
  let lastErrorText = '';

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) {
      return { authenticated: false, role, reason: 'aborted' };
    }

    if (!vault.has(role)) {
      const question =
        attempt === 1
          ? `Login required at ${loginUrl} for role "${role}". Enter credentials:`
          : `Login failed (${lastErrorText || 'still on login page'}). Re-enter credentials for "${role}" (attempt ${attempt}/${maxAttempts}):`;

      let credRes;
      try {
        credRes = await askUserFn(
          runId,
          {
            kind: 'credentials',
            role,
            question,
            fields: ['username', 'password'],
          },
          { db, vault, signal },
        );
      } catch (err) {
        if (db && runId) {
          await emit(
            runId,
            {
              type: 'warning',
              role: 'explorer',
              payload: { message: `Credential prompt cancelled/timed out: ${err.message}` },
            },
            { db },
          );
        }
        return { authenticated: false, role, reason: 'ask_user_cancelled' };
      }

      if (!credRes || !vault.has(role)) {
        return { authenticated: false, role, reason: 'no_credentials' };
      }
    }

    const history = [];
    let consecutiveFailures = 0;
    let prevSnap = null;

    for (let step = 1; step <= maxStepsPerAttempt; step += 1) {
      if (signal?.aborted) break;

      const obs = await captureSnapshot(page, prevSnap);
      prevSnap = obs;

      if (await isAuthenticatedNow(page, loginUrl)) {
        if (db && runId) {
          await emit(
            runId,
            {
              type: 'status',
              role: 'operator',
              payload: { state: 'AUTHENTICATED', authRole: role, url: page.url(), attempt },
            },
            { db },
          );
        }
        return { authenticated: true, role, context: roleContext, url: page.url(), attempt };
      }

      const tier = consecutiveFailures >= escalateAfter ? 'smart' : 'fast';
      const userPrompt = JSON.stringify({
        goal: `Log in for role "${role}" using placeholders {{cred.${role}.username}} and {{cred.${role}.password}}, then verify login succeeded.`,
        observation: {
          url: obs.url,
          title: obs.title,
          refs: obs.refs.map((r) => ({
            ref: r.ref,
            role: r.role,
            name: r.name,
            tag: r.tag,
            ...(r.inputType ? { inputType: r.inputType } : {}),
            state: r.state,
          })),
          textExcerpt: obs.textExcerpt.slice(0, 600),
        },
        history: history.slice(-4),
      });

      let turn;
      try {
        const res = await complete({
          runId,
          role: 'operator',
          tier,
          system: prompt.body,
          user: userPrompt,
          promptVersion: prompt.version,
          schema: OperatorTurnSchema,
          skills: ['login-flow'],
          db,
          ...llmOptions,
        });
        turn = res.data;
      } catch (err) {
        consecutiveFailures += 1;
        history.push({ step, ok: false, error: err?.message || String(err) });
        continue;
      }

      if (db && runId) {
        await emit(
          runId,
          {
            type: 'intent',
            role: 'operator',
            payload: redact({ text: turn.intent, step, attempt }, vault.listValues()),
          },
          { db },
        );
      }

      if (turn.action.action === 'ask_user') {
        if (turn.action.kind === 'otp') {
          const otpAns = await askUserFn(
            runId,
            { kind: 'otp', role, question: turn.action.question, fields: ['otp'] },
            { db, vault, signal },
          );
          if (otpAns?.otp) vault.set(role, { otp: String(otpAns.otp) });
        }
        history.push({ step, action: 'ask_user', ok: true });
        continue;
      }

      if (turn.action.action === 'finish') {
        history.push({ step, action: 'finish', status: turn.action.status });
        break;
      }

      try {
        const execRes = await executeAction(page, turn.action, vault, {
          guards,
          snapshot: obs,
        });
        consecutiveFailures = 0;
        history.push({
          step,
          action: turn.action.action,
          ok: true,
          persistedStep: execRes.persistedStep,
        });
        if (db && runId) {
          await emit(
            runId,
            {
              type: 'action',
              role: 'operator',
              payload: redact({ step, ...execRes.persistedStep }, vault.listValues()),
            },
            { db },
          );
        }
        if (turn.action.action === 'click' || turn.action.action === 'press') {
          await page.waitForLoadState('load', { timeout: 1000 }).catch(() => {});
          await page.waitForTimeout(50);
        }
      } catch (err) {
        consecutiveFailures += 1;
        const safeErr = redact(err?.message || String(err), vault.listValues());
        history.push({ step, action: turn.action.action, ok: false, error: safeErr });
      }
    }

    // Wait briefly for post-submit navigation/DOM update before final login check.
    await page.waitForLoadState('domcontentloaded').catch(() => {});
    if (await isAuthenticatedNow(page, loginUrl)) {
      if (db && runId) {
        await emit(
          runId,
          {
            type: 'status',
            role: 'operator',
            payload: { state: 'AUTHENTICATED', authRole: role, url: page.url(), attempt },
          },
          { db },
        );
      }
      return { authenticated: true, role, context: roleContext, url: page.url(), attempt };
    }

    const postSnap = await captureSnapshot(page);
    lastErrorText = redact(postSnap.textExcerpt.slice(0, 200), vault.listValues());
    vault.clear(role);

    if (db && runId) {
      await emit(
        runId,
        {
          type: 'warning',
          role: 'operator',
          payload: {
            message: `Login attempt ${attempt} failed for role "${role}"`,
            excerpt: lastErrorText,
          },
        },
        { db },
      );
    }
  }

  if (db && runId) {
    await emit(
      runId,
      {
        type: 'warning',
        role: 'explorer',
        payload: {
          message: `Continuing unauthenticated for role "${role}" after ${maxAttempts} failed login attempt(s).`,
        },
      },
      { db },
    );
  }
  return { authenticated: false, role, attempts: maxAttempts, reason: 'login_failed' };
}
