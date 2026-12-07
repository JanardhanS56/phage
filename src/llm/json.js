/**
 * Strip markdown code fences or surrounding prose to isolate JSON text.
 * @param {string} raw
 * @returns {string}
 */
export function stripJsonFences(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    return fenceMatch[1].trim();
  }
  return trimmed;
}

function tryParseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function extractBalancedJson(text) {
  const objIdx = text.indexOf('{');
  const arrIdx = text.indexOf('[');
  let start = -1;
  if (objIdx >= 0 && arrIdx >= 0) start = Math.min(objIdx, arrIdx);
  else start = Math.max(objIdx, arrIdx);
  if (start < 0) return null;

  const endChar = text[start] === '{' ? '}' : ']';
  const end = text.lastIndexOf(endChar);
  if (end <= start) return null;
  return text.slice(start, end + 1);
}

function formatZodIssues(zodError) {
  const issues = zodError?.issues || [];
  if (issues.length === 0) return zodError?.message || 'Schema validation failed';
  return issues
    .slice(0, 8)
    .map((issue) => {
      const loc = issue.path?.length ? issue.path.join('.') : '<root>';
      return `${loc}: ${issue.message}`;
    })
    .join('; ');
}

/**
 * Strip fences, parse JSON, and validate against an optional Zod schema.
 * @template T
 * @param {unknown} raw
 * @param {import('zod').ZodType<T>} [schema]
 * @returns {{ ok: true, data: T } | { ok: false, stage: 'parse' | 'validate', error: string }}
 */
export function parseAndValidateJson(raw, schema) {
  let parsedValue;

  if (typeof raw === 'string') {
    const stripped = stripJsonFences(raw);
    let attempt = tryParseJson(stripped);
    if (!attempt.ok) {
      const sliced = extractBalancedJson(stripped);
      if (sliced && sliced !== stripped) {
        const slicedAttempt = tryParseJson(sliced);
        if (slicedAttempt.ok) attempt = slicedAttempt;
      }
    }
    if (!attempt.ok) {
      return { ok: false, stage: 'parse', error: attempt.error };
    }
    parsedValue = attempt.value;
  } else if (raw !== null && typeof raw === 'object') {
    parsedValue = raw;
  } else {
    return { ok: false, stage: 'parse', error: 'Expected JSON string or object output' };
  }

  if (!schema || typeof schema.safeParse !== 'function') {
    return { ok: true, data: parsedValue };
  }

  const validation = schema.safeParse(parsedValue);
  if (!validation.success) {
    return {
      ok: false,
      stage: 'validate',
      error: formatZodIssues(validation.error),
    };
  }
  return { ok: true, data: validation.data };
}

/**
 * Build a concise repair instruction for a single retry when JSON parsing/validation fails.
 * @param {{ raw: string, error: string }} params
 * @returns {string}
 */
export function buildRepairPrompt({ raw, error }) {
  const snippet = String(raw ?? '').slice(0, 4000);
  return [
    'Your previous response was not valid JSON matching the required schema.',
    `Validation/parse error: ${error}`,
    'Return ONLY a valid JSON value (no markdown fences, no prose) that fixes this error.',
    'Previous output:',
    snippet,
  ].join('\n');
}
