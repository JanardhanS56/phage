import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { redact } from '../db/redact.js';
import { insertFinding, listFindings } from '../db/repo.js';
import { runTestCase } from '../executor/run-test.js';
import { complete } from '../llm/router.js';
import { emit } from '../orchestrator/events.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TRIAGE_PROMPT_PATH = path.resolve(__dirname, '../../prompts/triage.md');

export const TriageResponseSchema = z.object({
  verdict: z.enum(['app_bug', 'bad_test', 'env_issue']),
  severity: z.enum(['critical', 'major', 'minor', 'info']),
  confidence: z.number().min(0).max(1),
  title: z.string().min(1),
  explanation: z.string().min(1),
  evidence: z.array(z.string()).optional().default([]),
});

let cachedPrompt = null;

function loadTriagePrompt() {
  if (cachedPrompt) return cachedPrompt;
  const raw = fs.readFileSync(TRIAGE_PROMPT_PATH, 'utf8');
  const lines = raw.split(/\r?\n/);
  const verMatch = lines[0]?.match(/^version:\s*(.+)$/i);
  const version = verMatch ? verMatch[1].trim() : '1';
  const body = (verMatch ? lines.slice(1) : lines).join('\n').trim();
  cachedPrompt = { version, body };
  return cachedPrompt;
}

const SEVERITY_RANK = { critical: 0, major: 1, minor: 2, info: 3 };
const OBSERVED_SUFFIX_RE = /\s*\(Observed\s+(?:\d+×\s+)?(?:across|on)\s+[^)]+\)\.?$/;
const GENERIC_HTTP_CONSOLE_RE =
  /^Console error:\s*Failed to load resource: the server responded with a status of (\d{3})\b/i;
const DETERMINISTIC_FAILURE_RE =
  /Unable to locate element|locator failed|Exact locator not found|Text assertion failed|URL assertion failed|Count assertion failed/i;

function cleanFindingExplanation(f) {
  if (!f?.explanation) return f?.explanation ?? null;
  if (String(f.detector || '').toLowerCase() === 'dead_link') {
    return String(f.explanation).split(/\r?\nCall log:/i)[0].trim();
  }
  return f.explanation;
}

function isDeterministicRepeatFailure(firstFail, rerunOut) {
  if (!firstFail || !rerunOut || rerunOut.status !== 'fail') return false;
  if (firstFail.failedStep === undefined || firstFail.failedStep === null) return false;
  if (firstFail.failedStep !== rerunOut.failedStep) return false;
  const e1 = String(firstFail.error || '').replace(/\s+/g, ' ').trim();
  const e2 = String(rerunOut.error || '').replace(/\s+/g, ' ').trim();
  return Boolean(e1 && e1 === e2 && DETERMINISTIC_FAILURE_RE.test(e1));
}

function stripQueryForKey(title) {
  return String(title || '').replace(/(\/[^\s?)]+)\?[^\s)]+/g, '$1');
}

function formatPageLabel(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    return `${u.pathname || '/'}${u.search || ''}`;
  } catch {
    return s;
  }
}

function normalizeFindingKey(f) {
  const kind = String(f.kind || '').toLowerCase();
  const detector = String(f.detector || '').toLowerCase();
  const title = String(f.title || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const pageUrl = String(f.pageUrl ?? f.page_url ?? '').trim();
  const reqId = String(f.requirementId ?? f.requirement_id ?? '').trim();
  if (kind === 'passive') {
    const normTitle = stripQueryForKey(title);
    return `${kind}|${detector}|${normTitle}`;
  }
  return `${kind}|${title}|${reqId}|${pageUrl}`;
}

function buildGroupedExplanation(baseExplanation, pages, occurrences) {
  const cleanBase = String(baseExplanation || '').replace(OBSERVED_SUFFIX_RE, '').trim();
  const pageLabels = [...pages].map(formatPageLabel).filter(Boolean);
  if (pageLabels.length <= 1 && occurrences <= 1) {
    return baseExplanation ?? null;
  }
  let note;
  if (pageLabels.length > 1) {
    const preview = pageLabels.slice(0, 5).join(', ');
    const extra = pageLabels.length > 5 ? `, +${pageLabels.length - 5} more` : '';
    note = `(Observed ${occurrences}× across ${pageLabels.length} pages: ${preview}${extra})`;
  } else {
    const where = pageLabels[0] ? ` on ${pageLabels[0]}` : '';
    note = `(Observed ${occurrences}×${where})`;
  }
  return cleanBase ? `${cleanBase} ${note}` : note;
}

/**
 * Deduplicate and group merged findings across passive detectors (site-wide)
 * and triaged test failures, preserving affected pages and occurrence counts.
 * @param {Array<any>} findings
 */
export function dedupeFindings(findings = []) {
  const httpStatusesCaptured = new Set();
  for (const f of findings) {
    const det = String(f?.detector || '').toLowerCase();
    if (det === 'http_4xx' || det === 'http_5xx' || det === 'asset_404' || det === 'rate_limit') {
      const m = String(f?.title || '').match(/\b([45]\d\d)\b/);
      if (m) httpStatusesCaptured.add(m[1]);
      if (det === 'asset_404') httpStatusesCaptured.add('404');
      if (det === 'rate_limit') httpStatusesCaptured.add('429');
    }
  }

  const groups = new Map();
  const order = [];

  for (const f of findings) {
    if (!f || !f.title) continue;
    if (String(f.detector || '').toLowerCase() === 'console_error') {
      const consoleMatch = String(f.title).match(GENERIC_HTTP_CONSOLE_RE);
      if (consoleMatch && httpStatusesCaptured.has(consoleMatch[1])) {
        continue;
      }
    }
    const cleaned = { ...f, explanation: cleanFindingExplanation(f) };
    const key = normalizeFindingKey(cleaned);
    const pageUrl = String(cleaned.pageUrl ?? cleaned.page_url ?? '').trim();

    if (!groups.has(key)) {
      const entry = {
        item: cleaned,
        pages: new Set(pageUrl ? [pageUrl] : []),
        occurrences: 1,
      };
      groups.set(key, entry);
      order.push(entry);
      continue;
    }

    const entry = groups.get(key);
    const entryPage = String(entry.item.pageUrl ?? entry.item.page_url ?? '').trim();
    const isSameAlreadyGrouped =
      OBSERVED_SUFFIX_RE.test(String(cleaned.explanation || '')) &&
      cleaned.explanation === entry.item.explanation &&
      pageUrl === entryPage;
    if (!isSameAlreadyGrouped) {
      entry.occurrences += 1;
      if (pageUrl) entry.pages.add(pageUrl);
    }
    if ((SEVERITY_RANK[cleaned.severity] ?? 9) < (SEVERITY_RANK[entry.item.severity] ?? 9)) {
      entry.item.severity = cleaned.severity;
    }
    if (!entry.item.humanLabel && cleaned.humanLabel) {
      entry.item.humanLabel = cleaned.humanLabel;
      entry.item.humanNote = cleaned.humanNote ?? entry.item.humanNote ?? null;
      entry.item.labeledAt = cleaned.labeledAt ?? entry.item.labeledAt ?? null;
    }
  }

  return order.map((entry) => {
    if (String(entry.item.kind || '').toLowerCase() === 'passive') {
      entry.item.explanation = buildGroupedExplanation(
        entry.item.explanation,
        entry.pages,
        entry.occurrences,
      );
    }
    return entry.item;
  });
}

function normalizeDbFinding(row) {
  return {
    id: row.id,
    kind: row.kind,
    detector: row.detector || null,
    severity: row.severity || 'minor',
    title: row.title,
    explanation: row.explanation || null,
    requirementId: row.requirement_id || null,
    pageUrl: row.page_url || null,
    confidence: row.confidence ?? null,
    verdictModel: row.verdict_model || null,
    testResultId: row.test_result_id || null,
    humanLabel: row.human_label || null,
    humanNote: row.human_note || null,
  };
}

/**
 * Rerun each failed test up to twice (passing on rerun => flaky), classify
 * confirmed failures via the smart-tier triage LLM (temperature 0), and merge
 * + dedupe with passive findings.
 */
export async function triageFailures({
  runId = null,
  results = [],
  testCases = [],
  requirements = [],
  passiveFindings = [],
  browser = null,
  baseUrl = '',
  roleStorageStates = null,
  vault = null,
  guards = null,
  config = null,
  rerunFn = null,
  maxReruns = 2,
  concurrency = 3,
  db = null,
  llmOptions = {},
  signal = null,
} = {}) {
  const prompt = loadTriagePrompt();
  const reqMap = new Map((requirements || []).map((r) => [r.id, r]));
  const tcMap = new Map();
  for (const tc of testCases || []) {
    const tid = tc.localId || tc.local_id || tc.id;
    if (tid) tcMap.set(tid, tc);
    if (tc.dbId) tcMap.set(tc.dbId, tc);
  }

  const vaultSecrets = vault?.listValues ? vault.listValues() : [];
  const existingDbRows = db && runId ? await listFindings(runId, db).catch(() => []) : [];
  const existingNormalized = existingDbRows.map(normalizeDbFinding);
  const existingKeys = new Set(existingNormalized.map(normalizeFindingKey));

  const failedResults = (results || []).filter((r) => r && r.status === 'fail');
  const triagedSlots = new Array(failedResults.length).fill(null);

  async function triageOne(failRes) {
    if (signal?.aborted) return null;
    const tc = tcMap.get(failRes.testId) || tcMap.get(failRes.dbTestCaseId) || {
      id: failRes.testId,
      title: failRes.testId || 'Failed test',
      steps: [],
    };
    const reqId = tc.requirementId || tc.requirement_id || null;
    const requirement = reqId ? reqMap.get(reqId) || { id: reqId } : null;

    let passedOnRerun = false;
    let passedAttempt = null;
    let latestFail = failRes;

    for (let attempt = 2; attempt <= 1 + maxReruns; attempt += 1) {
      if (signal?.aborted) break;
      let rerunOut = null;
      if (typeof rerunFn === 'function') {
        rerunOut = await rerunFn(tc, attempt);
      } else if (browser) {
        rerunOut = await runTestCase({
          runId,
          testCase: tc,
          browser,
          baseUrl,
          roleStorageStates,
          vault,
          guards,
          config: config || undefined,
          db,
          llmOptions,
          allowHealing: false,
          attempt,
          signal,
        });
      } else {
        break;
      }

      if (rerunOut?.status === 'pass') {
        passedOnRerun = true;
        passedAttempt = attempt;
        break;
      }
      if (rerunOut) latestFail = rerunOut;
      if (isDeterministicRepeatFailure(failRes, rerunOut)) {
        break;
      }
    }

    if (passedOnRerun) {
      return {
        testResultId: failRes.testResultId || null,
        kind: 'flaky',
        detector: 'rerun',
        severity: 'minor',
        title: `Flaky test: ${tc.title}`,
        explanation: `Failed on initial run (${failRes.error || 'step error'}) but passed on rerun attempt ${passedAttempt}.`,
        requirementId: reqId,
        pageUrl: latestFail?.evidence?.url || baseUrl || null,
        confidence: 0.9,
        verdictModel: null,
      };
    }

    const triageInput = redact(
      {
        requirement,
        testCase: {
          id: tc.localId || tc.local_id || tc.id,
          title: tc.title,
          category: tc.category || null,
          steps: (tc.steps || []).map((s, idx) => ({
            stepIndex: idx,
            action: s.action,
            intent: s.intent,
            target: s.target || null,
          })),
        },
        failure: {
          failedStep: latestFail.failedStep ?? failRes.failedStep ?? null,
          error: latestFail.error || failRes.error || 'Unknown test failure',
          evidence: latestFail.evidence || failRes.evidence || null,
        },
      },
      vaultSecrets,
    );

    const llmRes = await complete({
      runId,
      role: 'triage',
      tier: 'smart',
      temperature: 0,
      skills: ['triage-guide'],
      system: prompt.body,
      promptVersion: prompt.version,
      user: JSON.stringify(triageInput),
      schema: TriageResponseSchema,
      db,
      ...llmOptions,
    });

    const data = llmRes.data;
    const evidenceSuffix =
      Array.isArray(data.evidence) && data.evidence.length > 0
        ? ` Evidence: ${data.evidence.join('; ')}`
        : '';

    return {
      testResultId: failRes.testResultId || null,
      kind: data.verdict,
      detector: 'assertion',
      severity: data.severity,
      title: data.title,
      explanation: `${data.explanation}${evidenceSuffix}`,
      requirementId: reqId,
      pageUrl: latestFail?.evidence?.url || failRes.evidence?.url || baseUrl || null,
      confidence: data.confidence,
      verdictModel: llmRes.model || null,
    };
  }

  const workerCount = Math.max(1, Math.min(Number(concurrency) || 3, failedResults.length || 1));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < failedResults.length) {
        if (signal?.aborted) break;
        const idx = cursor;
        cursor += 1;
        triagedSlots[idx] = await triageOne(failedResults[idx]);
      }
    }),
  );
  const newFindings = triagedSlots.filter(Boolean);

  const normalizedPassive = (passiveFindings || []).map((p) => ({
    kind: p.kind || 'passive',
    detector: p.detector || null,
    severity: p.severity || 'minor',
    title: p.title,
    explanation: p.explanation || null,
    requirementId: p.requirementId || null,
    pageUrl: p.pageUrl || null,
    confidence: p.confidence ?? null,
    verdictModel: p.verdictModel || null,
    testResultId: null,
  }));

  const merged = dedupeFindings([...existingNormalized, ...normalizedPassive, ...newFindings]);
  const persistedNew = [];

  for (const finding of merged) {
    const key = normalizeFindingKey(finding);
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);

    let saved = null;
    if (db && runId) {
      saved = await insertFinding({ runId, ...finding }, db);
      await emit(
        runId,
        {
          type: 'finding',
          role: 'triage',
          payload: {
            id: saved?.id || null,
            kind: finding.kind,
            severity: finding.severity,
            title: finding.title,
            requirementId: finding.requirementId,
            pageUrl: finding.pageUrl,
            confidence: finding.confidence,
          },
        },
        { db },
      );
    }
    persistedNew.push(saved ? normalizeDbFinding(saved) : finding);
  }

  const allFindings = [...existingNormalized, ...persistedNew];
  return {
    findings: allFindings,
    newlyCreated: persistedNew,
    counts: {
      total: allFindings.length,
      flaky: allFindings.filter((f) => f.kind === 'flaky').length,
      appBug: allFindings.filter((f) => f.kind === 'app_bug').length,
      badTest: allFindings.filter((f) => f.kind === 'bad_test').length,
      envIssue: allFindings.filter((f) => f.kind === 'env_issue').length,
      passive: allFindings.filter((f) => f.kind === 'passive').length,
    },
  };
}
