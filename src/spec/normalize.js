import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { complete } from '../llm/router.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROMPT_PATH = path.resolve(__dirname, '../../prompts/spec_normalizer.md');

export const RequirementSchema = z.object({
  id: z.string().regex(/^R\d+$/),
  text: z.string().min(1),
  source: z.enum(['spec', 'inferred']),
  section: z.string().optional(),
  confidence: z.number().min(0).max(1),
});

const SpecNormalizerLlmSchema = z.object({
  requirements: z.array(
    z.object({
      text: z.string().min(1),
      section: z.string().optional(),
      confidence: z.number().min(0).max(1).optional(),
    }),
  ),
});

let cachedPrompt = null;

function loadPrompt() {
  if (cachedPrompt) return cachedPrompt;
  const raw = fs.readFileSync(PROMPT_PATH, 'utf8');
  const lines = raw.split(/\r?\n/);
  const verMatch = lines[0]?.match(/^version:\s*(.+)$/i);
  const version = verMatch ? verMatch[1].trim() : '1';
  const body = (verMatch ? lines.slice(1) : lines).join('\n').trim();
  cachedPrompt = { version, body };
  return cachedPrompt;
}

/**
 * Split unstructured spec prose into chunks along paragraph/sentence boundaries.
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string[]}
 */
export function chunkSpecText(text, maxChars = 2500) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  const paragraphs = trimmed.split(/\n\s*\n+/);
  const chunks = [];
  let current = '';

  for (const para of paragraphs) {
    const p = para.trim();
    if (!p) continue;
    if (p.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      for (let i = 0; i < p.length; i += maxChars) {
        chunks.push(p.slice(i, i + maxChars));
      }
      continue;
    }
    const candidate = current ? `${current}\n\n${p}` : p;
    if (candidate.length > maxChars) {
      chunks.push(current);
      current = p;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Deduplicate raw requirement items and assign sequential IDs R1..Rn.
 */
export function finalizeRequirements(items, { startIndex = 1, defaultSource = 'spec', defaultConfidence = 0.85 } = {}) {
  const seen = new Set();
  const out = [];
  let idx = startIndex;

  for (const item of items || []) {
    const cleanText = String(item?.text || '').replace(/\s+/g, ' ').trim();
    if (!cleanText) continue;
    const key = cleanText.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const confRaw = Number(item?.confidence ?? defaultConfidence);
    const confidence = Number.isFinite(confRaw)
      ? Math.min(1, Math.max(0, Number(confRaw.toFixed(2))))
      : defaultConfidence;

    const req = {
      id: `R${idx}`,
      text: cleanText,
      source: item?.source === 'inferred' ? 'inferred' : defaultSource,
      ...(item?.section ? { section: String(item.section).trim() } : {}),
      confidence,
    };
    out.push(RequirementSchema.parse(req));
    idx += 1;
  }

  return out;
}

/**
 * Normalize either pre-parsed structured items (no LLM) or unstructured text
 * (chunked to the spec_normalizer LLM role) into Requirement[].
 */
export async function normalizeSpec(input, options = {}) {
  const rawText = typeof input === 'string' ? input : String(input?.rawText || '');
  const structuredItems = typeof input === 'object' && Array.isArray(input?.items) ? input.items : null;

  if (structuredItems && structuredItems.length > 0) {
    return {
      usedLlm: false,
      requirements: finalizeRequirements(structuredItems, {
        startIndex: options.startIndex ?? 1,
        defaultConfidence: 0.9,
      }),
    };
  }

  const chunks = chunkSpecText(rawText, options.chunkSize ?? 2500);
  if (chunks.length === 0) {
    return { usedLlm: false, requirements: [] };
  }

  const prompt = loadPrompt();
  const extracted = [];

  for (const chunk of chunks) {
    const res = await complete({
      runId: options.runId,
      role: 'spec_normalizer',
      system: prompt.body,
      user: chunk,
      promptVersion: prompt.version,
      schema: SpecNormalizerLlmSchema,
      skills: { role: 'spec_normalizer', text: chunk },
      db: options.db,
      mock: options.mock,
      clientFactory: options.clientFactory,
      keyPool: options.keyPool,
      llmConfig: options.llmConfig,
    });
    for (const r of res.data.requirements || []) {
      extracted.push({
        text: r.text,
        section: r.section,
        source: 'spec',
        confidence: r.confidence ?? 0.75,
      });
    }
  }

  return {
    usedLlm: true,
    requirements: finalizeRequirements(extracted, {
      startIndex: options.startIndex ?? 1,
      defaultConfidence: 0.75,
    }),
  };
}
