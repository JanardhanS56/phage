import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { captureSnapshot } from '../browser/snapshot.js';
import { redact } from '../db/redact.js';
import { complete } from '../llm/router.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HEALER_PROMPT_PATH = path.resolve(__dirname, '../../prompts/healer.md');

export const HealerResponseSchema = z.object({
  ref: z.string().min(1).nullable(),
  confidence: z.number().min(0).max(1),
  reason: z.string().min(1),
});

let cachedPrompt = null;

function loadHealerPrompt() {
  if (cachedPrompt) return cachedPrompt;
  const raw = fs.readFileSync(HEALER_PROMPT_PATH, 'utf8');
  const lines = raw.split(/\r?\n/);
  const verMatch = lines[0]?.match(/^version:\s*(.+)$/i);
  const version = verMatch ? verMatch[1].trim() : '1';
  const body = (verMatch ? lines.slice(1) : lines).join('\n').trim();
  cachedPrompt = { version, body };
  return cachedPrompt;
}

function compactObservation(obs) {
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
    textExcerpt: String(obs.textExcerpt || '').slice(0, 600),
  };
}

/**
 * Ask the fast-tier healer LLM to pick a replacement element ref from a fresh
 * ARIA snapshot when exact and fuzzy locator resolution fail.
 */
export async function healLocator({
  runId = null,
  page = null,
  step,
  snapshot = null,
  db = null,
  llmOptions = {},
  minConfidence = 0.45,
} = {}) {
  if (!step) {
    throw new TypeError('step is required for healLocator');
  }

  const obs = snapshot || (page ? await captureSnapshot(page) : null);
  if (!obs || !Array.isArray(obs.refs) || obs.refs.length === 0) {
    return {
      healed: false,
      ref: null,
      locator: null,
      confidence: 0,
      reason: 'No snapshot refs available for healing',
      snapshot: obs,
    };
  }

  const prompt = loadHealerPrompt();
  const userPayload = redact({
    step: {
      action: step.action,
      intent: step.intent || '',
      oldLocator: step.target || null,
      value: step.value,
    },
    observation: compactObservation(obs),
  });

  const res = await complete({
    runId,
    role: 'healer',
    tier: 'fast',
    system: prompt.body,
    promptVersion: prompt.version,
    user: JSON.stringify(userPayload),
    schema: HealerResponseSchema,
    db,
    ...llmOptions,
  });

  const { ref, confidence, reason } = res.data;
  if (!ref || confidence < minConfidence) {
    return {
      healed: false,
      ref: null,
      locator: null,
      confidence,
      reason: ref ? `Confidence ${confidence} below threshold ${minConfidence}: ${reason}` : reason,
      snapshot: obs,
      model: res.model || null,
    };
  }

  const entry = obs.refs.find((r) => r.ref === ref);
  if (!entry || !entry.locator) {
    return {
      healed: false,
      ref,
      locator: null,
      confidence: 0,
      reason: `Healer returned unknown ref "${ref}"`,
      snapshot: obs,
      model: res.model || null,
    };
  }

  return {
    healed: true,
    ref: entry.ref,
    locator: entry.locator,
    confidence,
    reason,
    snapshot: obs,
    model: res.model || null,
  };
}
