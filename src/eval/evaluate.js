import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { getConfig } from '../config.js';
import { getPool } from '../db/pool.js';
import { redact } from '../db/redact.js';
import {
  createExperiment,
  createRun,
  getRun,
  listEvents,
  listFindings,
  listLlmCalls,
  listResultsForRun,
  listSitePages,
  listSpecs,
  listTestCases,
  updateFindingMatch,
  updateRun,
} from '../db/repo.js';
import { submitUserAnswer } from '../orchestrator/ask.js';
import { subscribe } from '../orchestrator/events.js';
import { executeRun } from '../orchestrator/run.js';
import { ingestAndSaveSpecs } from '../spec/ingest.js';
import { renderComparisonMarkdown } from './aggregate.js';
import { aggregateRunMetrics, computeRunMetrics } from './metrics.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

export function parseEvalArgs(argv = []) {
  const opts = {
    bench: '',
    repeat: 1,
    experiment: '',
    noSkills: false,
    noHeal: false,
    singleModel: false,
    noPassive: false,
    replay: false,
    baseline: false,
    skipAuth: false,
    maxPages: 10,
    maxTests: 15,
    replayOf: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--bench' && argv[i + 1]) opts.bench = argv[++i];
    else if (arg === '--repeat' && argv[i + 1]) opts.repeat = Math.max(1, Number(argv[++i]) || 1);
    else if (arg === '--experiment' && argv[i + 1]) opts.experiment = argv[++i];
    else if (arg === '--max-pages' && argv[i + 1]) opts.maxPages = Math.max(1, Number(argv[++i]) || 10);
    else if (arg === '--max-tests' && argv[i + 1]) opts.maxTests = Math.max(1, Number(argv[++i]) || 15);
    else if (arg === '--replay-of' && argv[i + 1]) opts.replayOf = argv[++i];
    else if (arg === '--no-skills') opts.noSkills = true;
    else if (arg === '--no-heal') opts.noHeal = true;
    else if (arg === '--single-model') opts.singleModel = true;
    else if (arg === '--no-passive') opts.noPassive = true;
    else if (arg === '--replay') opts.replay = true;
    else if (arg === '--baseline') opts.baseline = true;
    else if (arg === '--skip-auth') opts.skipAuth = true;
  }

  if (!opts.experiment) {
    opts.experiment = opts.baseline ? 'baseline' : 'optimised';
  }
  return opts;
}

export async function loadBenchmark(benchName, { benchmarksDir = path.join(REPO_ROOT, 'benchmarks') } = {}) {
  const filePath = path.join(benchmarksDir, benchName.endsWith('.json') ? benchName : `${benchName}.json`);
  const raw = await fs.readFile(filePath, 'utf8');
  const bench = JSON.parse(raw);

  let specText = '';
  if (bench.specPath) {
    const specFile = path.isAbsolute(bench.specPath)
      ? bench.specPath
      : path.resolve(REPO_ROOT, bench.specPath);
    specText = await fs.readFile(specFile, 'utf8');
  }
  return { ...bench, specText };
}

function buildRunConfigFromAblations(opts, bench) {
  const forceTier = opts.baseline || opts.singleModel ? 'smart' : null;
  const skipCache = Boolean(opts.baseline);
  return {
    benchmark: bench.name,
    maxPages: opts.maxPages ?? 10,
    maxTests: opts.maxTests ?? 15,
    useSkills: !opts.noSkills,
    allowHealing: !opts.noHeal,
    noHeal: Boolean(opts.noHeal),
    noPassive: Boolean(opts.noPassive),
    ...(forceTier ? { forceTier } : {}),
    ...(skipCache ? { skipCache: true } : {}),
    ablations: {
      noSkills: Boolean(opts.noSkills),
      noHeal: Boolean(opts.noHeal),
      singleModel: Boolean(opts.singleModel),
      noPassive: Boolean(opts.noPassive),
      replay: Boolean(opts.replay),
      baseline: Boolean(opts.baseline),
    },
  };
}

async function promptAskUserCli(evt) {
  const payload = evt?.payload || {};
  const fields = Array.isArray(payload.fields) && payload.fields.length ? payload.fields : ['response'];
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    process.stderr.write(`\n[ask_user] ${payload.question || 'Input requested'}\n`);
    if (payload.kind === 'credentials') {
      process.stderr.write('(Leave blank and press Enter to skip login and continue unauthenticated)\n');
    }
    const answers = {};
    for (const field of fields) {
      const val = await rl.question(`${field}: `);
      answers[field] = val;
    }
    if (payload.kind === 'credentials' && Object.values(answers).every((v) => !String(v).trim())) {
      return { skip: true };
    }
    return answers;
  } finally {
    rl.close();
  }
}

function attachEvalAskHandler(runId, options, db) {
  let activePrompt = false;
  return subscribe(runId, (evt) => {
    if (evt?.type !== 'ask_user' || activePrompt) return;
    activePrompt = true;
    setImmediate(async () => {
      try {
        let answers;
        if (typeof options.onAskUser === 'function') {
          answers = await options.onAskUser(evt, runId);
        } else if (options.skipAuth || !process.stdin.isTTY) {
          answers = { skip: true };
        } else {
          answers = await promptAskUserCli(evt);
        }
        await submitUserAnswer(runId, answers ?? { skip: true }, { db });
      } catch {
        await submitUserAnswer(runId, { skip: true }, { db }).catch(() => {});
      } finally {
        activePrompt = false;
      }
    });
  });
}

/**
 * Evaluate Phage against a registered benchmark site, persist runs + experiment +
 * matched_bug_id + evalMetrics, and write eval.json & eval.md.
 */
export async function evaluateBenchmark(options = {}) {
  const benchName = options.bench;
  if (!benchName) throw new TypeError('--bench <name> is required');

  const repeat = Math.max(1, Number(options.repeat) || 1);
  const experimentName = options.experiment || (options.baseline ? 'baseline' : 'optimised');
  const db = options.db || getPool();
  const cfg = options.config || getConfig();
  const bench = options.benchmarkData || (await loadBenchmark(benchName, { benchmarksDir: options.benchmarksDir }));
  const runConfig = buildRunConfigFromAblations(options, bench);

  const experiment = await createExperiment(
    {
      name: experimentName,
      hypothesis: options.hypothesis || `Benchmark ${bench.name} (${JSON.stringify(runConfig.ablations)})`,
      notes: `url=${bench.url}`,
    },
    db,
  );

  const perRunResults = [];
  let replaySourceId = options.replayOf || null;

  for (let i = 0; i < repeat; i += 1) {
    const isReplayRun = Boolean(options.replay && (replaySourceId || i > 0));
    const mode = isReplayRun ? 'replay' : bench.specText ? 'full' : 'exploratory_nospec';

    const run = await createRun(
      {
        url: bench.url,
        mode,
        replayOf: isReplayRun ? replaySourceId : null,
        experimentId: experiment?.id || null,
        authorizationConfirmed: true,
        config: runConfig,
      },
      db,
    );

    if (!isReplayRun && bench.specText) {
      await ingestAndSaveSpecs(
        { runId: run.id, mode, specText: bench.specText },
        { db, config: cfg, mock: options.llmOptions?.mock ?? cfg.llmMock },
      );
    }

    const runner = options.executeRunFn || executeRun;
    const unsubscribeAsk = attachEvalAskHandler(run.id, options, db);
    let execRes;
    try {
      execRes = await runner(run.id, {
        db,
        config: cfg,
        llmOptions: options.llmOptions || {},
      });
    } finally {
      unsubscribeAsk();
    }

    if (!replaySourceId) replaySourceId = run.id;

    const [freshRun, specs, sitePages, testCases, results, findings, llmCalls, events] = await Promise.all([
      getRun(run.id, db),
      listSpecs(run.id, db),
      listSitePages(run.id, db),
      listTestCases(run.id, db),
      listResultsForRun(run.id, db),
      listFindings(run.id, db),
      listLlmCalls(run.id, db),
      listEvents(run.id, { sinceSeq: 0 }, db),
    ]);

    const evalMetrics = computeRunMetrics({
      run: freshRun || run,
      specs,
      sitePages,
      testCases,
      results,
      findings,
      llmCalls,
      events,
      benchmark: bench,
    });

    for (const m of evalMetrics.matches) {
      if (m.findingId && m.bugId) {
        await updateFindingMatch(m.findingId, m.bugId, db).catch(() => {});
      }
    }

    const mergedSummary = {
      ...(freshRun?.summary || execRes?.summary || {}),
      evalMetrics,
    };
    await updateRun(run.id, { summary: mergedSummary }, db);

    perRunResults.push({
      runId: run.id,
      status: freshRun?.status || execRes?.status || 'done',
      mode,
      metrics: evalMetrics,
    });
  }

  const aggregated = aggregateRunMetrics(perRunResults.map((r) => r.metrics));
  const comparisonMd = renderComparisonMarkdown([
    { experiment: experimentName, benchmark: bench.name, aggregated },
  ]);

  const evalBundle = redact({
    generatedAt: new Date().toISOString(),
    experiment: experimentName,
    experimentId: experiment?.id || null,
    benchmark: bench.name,
    url: bench.url,
    ablations: runConfig.ablations,
    repeat,
    aggregated,
    runs: perRunResults,
  });

  const mdLines = [
    `# Phage Benchmark Evaluation: ${experimentName} on ${bench.name}`,
    '',
    `- **URL:** ${bench.url}`,
    `- **Repeats:** ${repeat}`,
    `- **Ablations:** \`${JSON.stringify(runConfig.ablations)}\``,
    '',
    comparisonMd,
    '',
    '## Run IDs',
    ...perRunResults.map((r) => `- \`${r.runId}\` (${r.mode}, ${r.status}): validTestRate=${r.metrics.validTestRate}, bugDetectionRate=${r.metrics.bugDetectionRate ?? 'n/a'}, llmCalls=${r.metrics.llmCalls}, tokens=${r.metrics.tokens}`),
    '',
  ].join('\n');

  const outDir =
    options.outputDir ||
    path.join(REPO_ROOT, 'reports', 'eval', `${experimentName}-${bench.name}`.replace(/[^a-zA-Z0-9._-]/g, '_'));
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(path.join(outDir, 'eval.json'), JSON.stringify(evalBundle, null, 2), 'utf8');
  await fs.writeFile(path.join(outDir, 'eval.md'), mdLines, 'utf8');

  return { evalBundle, markdown: mdLines, outputDir: outDir };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const cliOpts = parseEvalArgs(process.argv.slice(2));
  const db = getPool();
  try {
    const out = await evaluateBenchmark({ ...cliOpts, db });
    console.log(out.markdown);
  } finally {
    await db.end();
  }
}
