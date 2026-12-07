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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OPERATOR_PROMPT_PATH = path.resolve(__dirname, '../../prompts/operator.md');

export const OperatorTurnSchema = z.object({
  intent: z.string().min(1),
  action: ActionSchema,
});

let cachedPrompt = null;

function loadOperatorPrompt() {
  if (cachedPrompt) return cachedPrompt;
  const raw = fs.readFileSync(OPERATOR_PROMPT_PATH, 'utf8');
  const lines = raw.split(/\r?\n/);
  const verMatch = lines[0]?.match(/^version:\s*(.+)$/i);
  const version = verMatch ? verMatch[1].trim() : '1';
  const body = (verMatch ? lines.slice(1) : lines).join('\n').trim();
  cachedPrompt = { version, body };
  return cachedPrompt;
}

function compactObsForOperator(obs) {
  return {
    url: obs.url,
    title: obs.title,
    refs: (obs.refs || []).slice(0, 80).map((r) => ({
      ref: r.ref,
      role: r.role,
      name: r.name,
      tag: r.tag,
      ...(r.inputType ? { inputType: r.inputType } : {}),
      state: r.state,
    })),
    textExcerpt: String(obs.textExcerpt || '').slice(0, 700),
    ...(obs.diff ? { diff: obs.diff } : {}),
  };
}

async function handleAskUserControl({ runId, action, vault, askUserFn, db, signal }) {
  const fields =
    action.fields && action.fields.length > 0
      ? action.fields
      : action.kind === 'credentials'
        ? ['username', 'password']
        : action.kind === 'otp'
          ? ['otp']
          : action.kind === 'confirm'
            ? ['confirm']
            : ['response'];

  const role = action.role || 'user';
  const answer = await askUserFn(
    runId,
    {
      kind: action.kind,
      role,
      question: action.question,
      fields,
    },
    { db, vault, signal },
  );

  if (action.kind === 'otp' && answer?.otp) {
    vault?.set(role, { otp: String(answer.otp) });
  }
  return answer;
}

/**
 * Execute an intent-only step or exploratory goal via a bounded observe->act
 * LLM loop, escalating from fast to smart tier after N failures and converting
 * ref-based actions into replayable semantic steps.
 */
export async function runOperator({
  runId = null,
  page,
  goal,
  baseUrl = '',
  vault = null,
  guards = null,
  askUserFn = askUser,
  db = null,
  llmOptions = {},
  maxSteps = 8,
  escalateAfter,
  skills = {},
  signal = null,
} = {}) {
  if (!page) throw new TypeError('page is required');
  if (!goal) throw new TypeError('goal is required');

  const prompt = loadOperatorPrompt();
  const llmCfg = llmOptions.llmConfig || loadLlmConfig();
  const threshold = escalateAfter ?? llmCfg.escalation?.operatorToSmartAfterFailures ?? 2;
  const vaultSecrets = vault?.listValues ? vault.listValues() : [];

  const history = [];
  const recordedSteps = [];
  let prevSnap = null;
  let consecutiveFailures = 0;
  let lastError = null;
  let stepsExecuted = 0;

  for (let stepIdx = 1; stepIdx <= maxSteps; stepIdx += 1) {
    if (signal?.aborted) {
      return {
        ok: false,
        status: 'blocked',
        summary: 'Aborted by cancellation signal',
        recordedSteps,
        stepsExecuted,
        finalUrl: page.url(),
      };
    }

    const obs = await captureSnapshot(page, prevSnap);
    prevSnap = obs;

    const tier = consecutiveFailures >= threshold ? 'smart' : 'fast';
    const skillContext = {
      url: obs.url,
      text: obs.textExcerpt,
      hasForm: (obs.refs || []).some((r) => ['textbox', 'combobox', 'checkbox'].includes(r.role)),
      hasPasswordField: (obs.refs || []).some((r) => r.inputType === 'password'),
      ...skills,
    };

    const userPrompt = JSON.stringify(
      redact(
        {
          goal,
          baseUrl,
          observation: compactObsForOperator(obs),
          history: history.slice(-5),
          remainingSteps: maxSteps - stepIdx + 1,
        },
        vaultSecrets,
      ),
    );

    let turn;
    try {
      const res = await complete({
        runId,
        role: 'operator',
        tier,
        system: prompt.body,
        promptVersion: prompt.version,
        user: userPrompt,
        schema: OperatorTurnSchema,
        skills: skillContext,
        db,
        ...llmOptions,
      });
      turn = res.data;
    } catch (err) {
      consecutiveFailures += 1;
      lastError = err?.message || String(err);
      history.push({ step: stepIdx, tier, ok: false, error: redact(lastError, vaultSecrets) });
      continue;
    }

    if (db && runId) {
      await emit(
        runId,
        {
          type: 'intent',
          role: 'operator',
          payload: redact({ text: turn.intent, step: stepIdx, tier }, vaultSecrets),
        },
        { db },
      );
    }

    if (turn.action.action === 'finish') {
      const ok = turn.action.status === 'pass';
      return {
        ok,
        status: turn.action.status,
        summary: turn.action.summary,
        recordedSteps,
        stepsExecuted,
        finalUrl: page.url(),
      };
    }

    if (turn.action.action === 'note') {
      history.push({ step: stepIdx, action: 'note', ok: true, text: turn.action.text });
      continue;
    }

    if (turn.action.action === 'ask_user') {
      try {
        await handleAskUserControl({ runId, action: turn.action, vault, askUserFn, db, signal });
        history.push({ step: stepIdx, action: 'ask_user', kind: turn.action.kind, ok: true });
      } catch (err) {
        return {
          ok: false,
          status: 'blocked',
          summary: `ask_user failed: ${err?.message || String(err)}`,
          recordedSteps,
          stepsExecuted,
          finalUrl: page.url(),
        };
      }
      continue;
    }

    try {
      let execRes;
      try {
        execRes = await executeAction(page, turn.action, { vault, guards, snapshot: obs });
      } catch (err) {
        if (err?.code === 'DESTRUCTIVE_CONFIRM_REQUIRED') {
          const confirmAns = await askUserFn(
            runId,
            {
              kind: 'confirm',
              role: 'operator',
              question: `${err.message}. Allow this destructive action?`,
              fields: ['confirm'],
            },
            { db, vault, signal },
          );
          const approved = ['yes', 'true', '1', 'allow', 'ok', 'confirm'].includes(
            String(confirmAns?.confirm ?? confirmAns?.response ?? '').trim().toLowerCase(),
          );
          if (!approved) throw err;
          execRes = await executeAction(page, turn.action, {
            vault,
            guards,
            snapshot: obs,
            allowDestructiveOverride: true,
          });
        } else {
          throw err;
        }
      }

      stepsExecuted += 1;
      consecutiveFailures = 0;
      if (execRes.persistedStep) {
        recordedSteps.push({
          ...execRes.persistedStep,
          intent: execRes.persistedStep.intent || turn.intent,
        });
      }
      if (db && runId) {
        await emit(
          runId,
          {
            type: 'action',
            role: 'operator',
            payload: redact(execRes.persistedStep || { action: turn.action.action }, vaultSecrets),
          },
          { db },
        );
      }
      history.push({
        step: stepIdx,
        action: turn.action.action,
        target: execRes.targetName || undefined,
        ok: true,
      });
    } catch (err) {
      consecutiveFailures += 1;
      lastError = err?.message || String(err);
      history.push({
        step: stepIdx,
        tier,
        action: turn.action.action,
        ok: false,
        error: redact(lastError, vaultSecrets),
      });
      if (err?.code === 'MAX_ACTIONS_EXCEEDED' || err?.code === 'RUN_TIME_EXCEEDED') {
        return {
          ok: false,
          status: 'blocked',
          summary: lastError,
          recordedSteps,
          stepsExecuted,
          finalUrl: page.url(),
        };
      }
    }
  }

  return {
    ok: false,
    status: 'fail',
    summary: lastError || `Operator exhausted step budget (${maxSteps})`,
    recordedSteps,
    stepsExecuted,
    finalUrl: page.url(),
  };
}
