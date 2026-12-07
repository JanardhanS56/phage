import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getConfig } from '../config.js';
import { closePool, getPool } from '../db/pool.js';
import { redact } from '../db/redact.js';
import {
  listEvents,
  listFindings,
  listLlmCalls,
  listResultsForRun,
  listSitePages,
  listSpecs,
  listTestCases,
} from '../db/repo.js';

const CRED_PLACEHOLDER_RE = /^\{\{cred\.[a-zA-Z0-9_.-]+\}\}$/;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const QUERY_SECRET_RE =
  /([?&](?:token|access_token|refresh_token|id_token|api_key|apikey|key|secret|password|passwd|pwd|auth|code|session|sid)=)[^&\s"'<>]+/gi;
const COOKIE_SECRET_RE =
  /\b(session(?:id)?|connect\.sid|phpsessid|jsessionid|csrftoken|xsrf-token|auth_token)=([^\s;"'<>]+)/gi;
const JSON_SECRET_RE =
  /("(?:password|passwd|pwd|secret|api_?key|token|access_?token|refresh_?token|cookie|authorization)"\s*:\s*")((?!\{\{cred\.|\[REDACTED\])[^"]+)(")/gi;
const KV_SECRET_RE =
  /\b(password|passwd|pwd|secret|token|api_key|apikey)\s*[:=]\s*(?!\{\{cred\.|\[REDACTED\])([^\s,;'"}\]]{4,})/gi;
const PHONE_RE =
  /(?:(?:\+\d{1,3}[\s.-])(?:\(\d{3}\)|\d{3})|\(\d{3}\))[\s.-]?\d{3}[\s.-]\d{4}\b/g;

/**
 * Extract lowercase hostname from a run URL for site-level train/val splitting.
 * @param {string} urlString
 * @returns {string}
 */
export function extractSiteHost(urlString) {
  try {
    return new URL(String(urlString || '')).hostname.toLowerCase() || 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Deterministically assign each unique site host to 'train' or 'val'
 * so all runs from the same site stay in the same split.
 * @param {string[]} hosts
 * @param {number} [valRatio]
 * @returns {Map<string, 'train' | 'val'>}
 */
export function assignSiteSplits(hosts, valRatio = 0.2) {
  const unique = [...new Set((hosts || []).filter(Boolean))].sort();
  const splits = new Map();
  if (unique.length === 0) return splits;
  if (unique.length === 1 || valRatio <= 0) {
    for (const host of unique) splits.set(host, 'train');
    return splits;
  }

  const scored = unique
    .map((host) => ({
      host,
      score: crypto.createHash('sha256').update(host).digest().readUInt32BE(0),
    }))
    .sort((a, b) => a.score - b.score || a.host.localeCompare(b.host));

  const valCount = Math.min(unique.length - 1, Math.max(1, Math.round(unique.length * valRatio)));
  const valSet = new Set(scored.slice(0, valCount).map((entry) => entry.host));

  for (const host of unique) {
    splits.set(host, valSet.has(host) ? 'val' : 'train');
  }
  return splits;
}

function scrubPiiString(text) {
  if (typeof text !== 'string' || CRED_PLACEHOLDER_RE.test(text)) return text;
  return text
    .replace(QUERY_SECRET_RE, '$1[REDACTED]')
    .replace(COOKIE_SECRET_RE, '$1=[REDACTED]')
    .replace(JSON_SECRET_RE, '$1[REDACTED]$3')
    .replace(KV_SECRET_RE, '$1=[REDACTED]')
    .replace(EMAIL_RE, '[EMAIL_REDACTED]')
    .replace(PHONE_RE, '[PHONE_REDACTED]');
}

function scrubNode(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubPiiString(value);
  if (typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(scrubNode);

  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = scrubNode(v);
  }
  return out;
}

/**
 * Perform second-pass secret redaction (src/db/redact.js) plus PII and embedded
 * token/credential scrubbing while preserving {{cred.<role>.<field>}} placeholders.
 * @template T
 * @param {T} value
 * @param {string[]} [extraSecrets]
 * @returns {T}
 */
export function scrubPiiAndSecrets(value, extraSecrets = []) {
  const redacted = redact(value, extraSecrets);
  return scrubNode(redacted);
}

function serializeSafeJsonlLine(record, extraSecrets = []) {
  const cleaned = scrubPiiAndSecrets(record, extraSecrets);
  let line = JSON.stringify(cleaned);
  for (const secret of extraSecrets || []) {
    if (typeof secret === 'string' && secret.length >= 4 && !CRED_PLACEHOLDER_RE.test(secret)) {
      if (line.includes(secret)) {
        line = line.split(secret).join('[REDACTED]');
      }
    }
  }
  return line;
}

function collectRuntimeSecrets(cfg, extraSecrets = []) {
  const fromCfg = [
    cfg?.accessPasscode,
    cfg?.appSecret,
    cfg?.databaseUrl,
    ...(cfg?.nvidiaApiKeys || []),
    ...(cfg?.openrouterApiKeys || []),
    ...(cfg?.groqApiKeys || []),
  ].filter(Boolean);
  return [...new Set([...fromCfg, ...(extraSecrets || [])])];
}

async function fetchConsentedRunsAndExcludedCount(db) {
  const consentedRes = await db.query(
    'SELECT * FROM runs WHERE consent_training = true ORDER BY created_at ASC',
  );
  const allRows = Array.isArray(consentedRes?.rows) ? consentedRes.rows : [];
  const consentedRuns = allRows.filter((r) => r && r.consent_training === true);

  let excludedNonConsented = allRows.length - consentedRuns.length;
  try {
    const countRes = await db.query(
      'SELECT COUNT(*)::int AS cnt FROM runs WHERE consent_training IS NOT TRUE',
    );
    const dbCount = countRes?.rows?.[0]?.cnt;
    if (typeof dbCount === 'number' && Number.isFinite(dbCount)) {
      excludedNonConsented = dbCount;
    }
  } catch {
    // Custom mock DBs may not handle COUNT(*) queries; keep row-filtered count.
  }

  return { consentedRuns, excludedNonConsented };
}

function buildDatasetCard({
  exportedAt,
  outDir,
  consentedRuns,
  excludedNonConsented,
  siteSplits,
  counts,
  triageLabels,
}) {
  const trainHosts = [...siteSplits.entries()].filter(([, s]) => s === 'train').map(([h]) => h);
  const valHosts = [...siteSplits.entries()].filter(([, s]) => s === 'val').map(([h]) => h);

  return [
    '# Phage QA Training Dataset Card',
    '',
    `- **Exported at:** ${exportedAt}`,
    `- **Output directory:** \`${outDir}\``,
    `- **Consent gate:** Only runs with \`runs.consent_training = true\` are included (${consentedRuns.length} consented runs exported; ${excludedNonConsented} non-consented runs excluded).`,
    '- **Privacy & redaction:** Second-pass redaction via `src/db/redact.js` plus email, phone, query/cookie token, and embedded credential scrubbing; credential inputs remain `{{cred.<role>.<field>}}` placeholders only.',
    '- **Train / validation split:** Grouped strictly by `siteHost` (zero site overlap across splits).',
    '',
    '## Site Splits',
    `- **Train hosts (${trainHosts.length}):** ${trainHosts.length ? trainHosts.map((h) => `\`${h}\``).join(', ') : '_none_'}`,
    `- **Validation hosts (${valHosts.length}):** ${valHosts.length ? valHosts.map((h) => `\`${h}\``).join(', ') : '_none_ (add >=2 distinct consented hosts for held-out validation)_'}`,
    '',
    '## Dataset Counts',
    '| Dataset | Total | Train | Validation | Description |',
    '|---|---:|---:|---:|---|',
    `| \`trajectories.jsonl\` | ${counts.trajectories.total} | ${counts.trajectories.train} | ${counts.trajectories.val} | Agent events & operator \`(observation, goal) -> action\` trajectories |`,
    `| \`planner.jsonl\` | ${counts.planner.total} | ${counts.planner.train} | ${counts.planner.val} | Planner LLM prompt/response pairs with spec & site-map context |`,
    `| \`triage.jsonl\` | ${counts.triage.total} | ${counts.triage.train} | ${counts.triage.val} | Findings paired with triage evidence, LLM verdict, and human labels |`,
    `| \`healer.jsonl\` | ${counts.healer.total} | ${counts.healer.train} | ${counts.healer.val} | Locator healer LLM calls and healed test execution records |`,
    '',
    '## Triage Human Label Breakdown',
    `- \`true_bug\`: ${triageLabels.true_bug}`,
    `- \`false_positive\`: ${triageLabels.false_positive}`,
    `- \`bad_test\`: ${triageLabels.bad_test}`,
    `- \`duplicate\`: ${triageLabels.duplicate}`,
    `- \`unlabelled\`: ${triageLabels.unlabelled}`,
    '',
    '## Loading & Fine-Tuning Notes',
    '- Split files are written to `train/*.jsonl` and `val/*.jsonl` alongside the combined `*.jsonl` files.',
    '- Suitable for Kaggle/Colab T4 (16 GB) QLoRA fine-tuning of small open models for triage classification and locator healing.',
    '',
  ].join('\n');
}

async function writeJsonlFiles(outDir, name, records, extraSecrets) {
  const trainLines = [];
  const valLines = [];
  const allLines = [];

  for (const record of records) {
    const line = serializeSafeJsonlLine(record, extraSecrets);
    allLines.push(line);
    if (record.split === 'val') valLines.push(line);
    else trainLines.push(line);
  }

  const joinLines = (lines) => (lines.length ? `${lines.join('\n')}\n` : '');
  await fs.writeFile(path.join(outDir, `${name}.jsonl`), joinLines(allLines), 'utf8');
  await fs.writeFile(path.join(outDir, 'train', `${name}.jsonl`), joinLines(trainLines), 'utf8');
  await fs.writeFile(path.join(outDir, 'val', `${name}.jsonl`), joinLines(valLines), 'utf8');

  return {
    total: allLines.length,
    train: trainLines.length,
    val: valLines.length,
  };
}

/**
 * Export consented Phage runs (consent_training = true) into redacted JSONL datasets
 * for trajectories, planner, triage, and healer, split by site host, plus DATASET_CARD.md.
 * @param {{ outDir?: string, db?: any, extraSecrets?: string[], valRatio?: number }} [options]
 */
export async function exportDataset(options = {}) {
  const cfg = getConfig();
  const db = options.db || getPool();
  const outDir = path.resolve(options.outDir || path.join('data', 'export'));
  const extraSecrets = collectRuntimeSecrets(cfg, options.extraSecrets);
  const valRatio = options.valRatio ?? 0.2;

  const { consentedRuns, excludedNonConsented } = await fetchConsentedRunsAndExcludedCount(db);
  const siteSplits = assignSiteSplits(
    consentedRuns.map((r) => extractSiteHost(r.url)),
    valRatio,
  );

  const buckets = {
    trajectories: [],
    planner: [],
    triage: [],
    healer: [],
  };
  const triageLabels = {
    true_bug: 0,
    false_positive: 0,
    bad_test: 0,
    duplicate: 0,
    unlabelled: 0,
  };

  for (const run of consentedRuns) {
    if (run.consent_training !== true) continue;
    const siteHost = extractSiteHost(run.url);
    const split = siteSplits.get(siteHost) || 'train';

    const [events, llmCalls, findings, results, specs, testCases, sitePages] = await Promise.all([
      listEvents(run.id, { sinceSeq: 0 }, db),
      listLlmCalls(run.id, db),
      listFindings(run.id, db),
      listResultsForRun(run.id, db),
      listSpecs(run.id, db),
      listTestCases(run.id, db),
      listSitePages(run.id, db),
    ]);

    const resultById = new Map((results || []).map((r) => [r.id, r]));
    const triageLlmCalls = (llmCalls || []).filter((c) => c.role === 'triage' && c.ok !== false);

    for (const evt of events || []) {
      if (evt.type === 'heartbeat') continue;
      buckets.trajectories.push({
        kind: 'event',
        runId: run.id,
        siteHost,
        split,
        seq: evt.seq,
        ts: evt.ts,
        type: evt.type,
        role: evt.role,
        payload: evt.payload,
      });
    }

    for (const call of llmCalls || []) {
      if (call.ok === false) continue;
      if (call.role === 'operator') {
        buckets.trajectories.push({
          kind: 'operator_step',
          runId: run.id,
          siteHost,
          split,
          llmCallId: call.id,
          tier: call.tier,
          model: call.model,
          promptVersion: call.prompt_version,
          skills: call.skills,
          input: call.request,
          output: call.response,
        });
      } else if (call.role === 'planner') {
        buckets.planner.push({
          runId: run.id,
          siteHost,
          split,
          llmCallId: call.id,
          tier: call.tier,
          model: call.model,
          promptVersion: call.prompt_version,
          skills: call.skills,
          specsCount: (specs || []).length,
          pagesCount: (sitePages || []).length,
          testCasesCount: (testCases || []).length,
          input: call.request,
          output: call.response,
        });
      } else if (call.role === 'healer') {
        buckets.healer.push({
          kind: 'healer_llm',
          runId: run.id,
          siteHost,
          split,
          llmCallId: call.id,
          tier: call.tier,
          model: call.model,
          promptVersion: call.prompt_version,
          input: call.request,
          output: call.response,
        });
      }
    }

    for (const tr of results || []) {
      const evidenceHeals = Array.isArray(tr.evidence?.heals) ? tr.evidence.heals : [];
      if (Number(tr.heals || 0) > 0 || evidenceHeals.length > 0) {
        buckets.healer.push({
          kind: 'healed_result',
          runId: run.id,
          siteHost,
          split,
          testCaseId: tr.test_case_id,
          localId: tr.local_id,
          testTitle: tr.test_title,
          status: tr.status,
          passed: tr.status === 'passed',
          healsCount: Number(tr.heals || evidenceHeals.length || 0),
          heals: evidenceHeals,
          error: tr.error,
        });
      }
    }

    for (const finding of findings || []) {
      const label = finding.human_label || 'unlabelled';
      if (label in triageLabels) triageLabels[label] += 1;
      else triageLabels.unlabelled += 1;

      const linkedResult = finding.test_result_id ? resultById.get(finding.test_result_id) || null : null;
      const matchingTriageCall = triageLlmCalls.find((c) => {
        const reqText = JSON.stringify(c.request || '');
        return (
          (linkedResult?.local_id && reqText.includes(String(linkedResult.local_id))) ||
          (finding.title && reqText.includes(String(finding.title).slice(0, 40)))
        );
      });

      buckets.triage.push({
        runId: run.id,
        siteHost,
        split,
        findingId: finding.id,
        kind: finding.kind,
        detector: finding.detector,
        severity: finding.severity,
        title: finding.title,
        explanation: finding.explanation,
        requirementId: finding.requirement_id,
        pageUrl: finding.page_url,
        confidence: finding.confidence,
        verdictModel: finding.verdict_model,
        matchedBugId: finding.matched_bug_id,
        humanLabel: finding.human_label || null,
        humanNote: finding.human_note || null,
        labeledAt: finding.labeled_at || null,
        testResult: linkedResult
          ? {
              localId: linkedResult.local_id,
              testTitle: linkedResult.test_title,
              status: linkedResult.status,
              failedStep: linkedResult.failed_step,
              error: linkedResult.error,
            }
          : null,
        triageLlmInput: matchingTriageCall?.request || null,
        triageLlmOutput: matchingTriageCall?.response || null,
      });
    }
  }

  await fs.mkdir(path.join(outDir, 'train'), { recursive: true });
  await fs.mkdir(path.join(outDir, 'val'), { recursive: true });

  const counts = {
    trajectories: await writeJsonlFiles(outDir, 'trajectories', buckets.trajectories, extraSecrets),
    planner: await writeJsonlFiles(outDir, 'planner', buckets.planner, extraSecrets),
    triage: await writeJsonlFiles(outDir, 'triage', buckets.triage, extraSecrets),
    healer: await writeJsonlFiles(outDir, 'healer', buckets.healer, extraSecrets),
  };

  const exportedAt = new Date().toISOString();
  const card = buildDatasetCard({
    exportedAt,
    outDir,
    consentedRuns,
    excludedNonConsented,
    siteSplits,
    counts,
    triageLabels,
  });
  await fs.writeFile(path.join(outDir, 'DATASET_CARD.md'), card, 'utf8');

  return {
    outDir,
    exportedAt,
    consentedRuns: consentedRuns.length,
    excludedNonConsented,
    sites: Object.fromEntries(siteSplits),
    counts,
    triageLabels,
  };
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if ((argv[i] === '--out' || argv[i] === '-o') && argv[i + 1]) {
      args.outDir = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--val-ratio' && argv[i + 1]) {
      args.valRatio = Number(argv[i + 1]);
      i += 1;
    }
  }
  return args;
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    const summary = await exportDataset(cli);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } finally {
    await closePool();
  }
}
