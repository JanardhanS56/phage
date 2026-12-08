import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { complete } from '../../llm/router.js';
import { finalizeRequirements } from '../normalize.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROMPT_PATH = path.resolve(__dirname, '../../../prompts/vision_spec.md');

const VisionSpecSchema = z.object({
  summary: z.string().optional(),
  requirements: z
    .array(
      z.object({
        text: z.string().min(1),
        section: z.string().optional(),
        confidence: z.number().min(0).max(1).optional(),
      }),
    )
    .default([]),
});

let cachedPrompt = null;

function loadVisionPrompt() {
  if (cachedPrompt) return cachedPrompt;
  const raw = fs.readFileSync(PROMPT_PATH, 'utf8');
  const lines = raw.split(/\r?\n/);
  const verMatch = lines[0]?.match(/^version:\s*(.+)$/i);
  const version = verMatch ? verMatch[1].trim() : '1';
  const body = (verMatch ? lines.slice(1) : lines).join('\n').trim();
  cachedPrompt = { version, body };
  return cachedPrompt;
}

export function inferImageMimeType(filename = '', explicitMime = '') {
  if (explicitMime && explicitMime.startsWith('image/')) return explicitMime;
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/png';
}

/**
 * Extract QA requirements from a mockup/wireframe image via the vision_judge role.
 * All LLM calls go through src/llm/router.js and support LLM_MOCK=1.
 * @param {{ filename?: string | null, buffer: Buffer, mimetype?: string | null }} input
 * @param {object} [options]
 */
export async function parseImageMockup(input, options = {}) {
  const buffer = Buffer.isBuffer(input?.buffer)
    ? input.buffer
    : input?.base64
      ? Buffer.from(input.base64, 'base64')
      : Buffer.alloc(0);

  if (buffer.length === 0) {
    return { format: 'image', rawText: '', requirements: [], usedLlm: false };
  }

  const filename = input?.filename || 'mockup.png';
  const mimeType = inferImageMimeType(filename, input?.mimetype || '');
  const prompt = loadVisionPrompt();

  const res = await complete({
    runId: options.runId,
    role: 'vision_judge',
    system: prompt.body,
    user: `Extract testable UI and functional requirements from mockup "${filename}".`,
    images: [{ base64: buffer.toString('base64'), mimeType }],
    promptVersion: prompt.version,
    schema: VisionSpecSchema,
    skipCache: options.skipCache,
    db: options.db,
    mock: options.mock,
    mockDir: options.mockDir,
    clientFactory: options.clientFactory,
    keyPool: options.keyPool,
    llmConfig: options.llmConfig,
  });

  const rawItems = (res.data.requirements || []).map((r) => ({
    text: r.text,
    section: r.section || `Mockup (${filename})`,
    source: 'spec',
    confidence: r.confidence ?? 0.8,
  }));

  const requirements = finalizeRequirements(rawItems, {
    startIndex: options.startIndex ?? 1,
    defaultConfidence: 0.8,
  });

  const summaryLine = res.data.summary ? `Summary: ${res.data.summary}` : '';
  const reqLines = requirements.map((r) => `- ${r.text}`);
  const rawText = [`[Mockup image: ${filename}]`, summaryLine, ...reqLines]
    .filter(Boolean)
    .join('\n');

  return {
    format: 'image',
    rawText,
    requirements,
    usedLlm: true,
  };
}
