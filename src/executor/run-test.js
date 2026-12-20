import { executeAction } from '../browser/actions.js';
import { captureScreenshot, createRoleContext } from '../browser/session.js';
import { getConfig } from '../config.js';
import { redact } from '../db/redact.js';
import { insertArtifact, insertResult, updateTestCaseSteps } from '../db/repo.js';
import { askUser } from '../orchestrator/ask.js';
import { emit } from '../orchestrator/events.js';
import { healLocator } from './heal.js';
import { locateElement } from './locate.js';
import { runOperator } from './operator.js';

const INTERACTIVE_TARGETED_ACTIONS = new Set(['click', 'fill', 'select', 'check', 'hover']);

function resolveUrl(rawUrl, baseUrl) {
  if (!rawUrl) return rawUrl;
  try {
    return baseUrl ? new URL(String(rawUrl), baseUrl).toString() : String(rawUrl);
  } catch {
    return String(rawUrl);
  }
}

function isIntentOnlyStep(step) {
  if (!step) return false;
  if (!step.action || step.action === 'intent') return true;
  if (INTERACTIVE_TARGETED_ACTIONS.has(step.action) && !step.target && !step.ref) return true;
  return false;
}

async function captureFailureEvidence({
  page,
  runId,
  testId,
  stepIndex,
  attempt = 1,
  error,
  consoleErrors,
  artifactsDir,
  db,
  vaultSecrets,
}) {
  const url = page.url();
  const title = await page.title().catch(() => '');
  const trimmedDom = await page
    .evaluate(() => (document.body ? document.body.innerHTML.slice(0, 3000) : ''))
    .catch(() => '');

  let screenshotArtifactId = null;
  let screenshotUrl = null;
  try {
    const shotName =
      attempt > 1 ? `fail-${testId}-step-${stepIndex}-attempt-${attempt}` : `fail-${testId}-step-${stepIndex}`;
    const shot = await captureScreenshot(page, {
      runId: runId || 'run',
      name: shotName,
      artifactsDir,
    });
    if (db && runId) {
      const art = await insertArtifact(
        { runId, kind: 'screenshot', path: shot.relativePath, bytes: shot.bytes },
        db,
      );
      if (art?.id) {
        screenshotArtifactId = art.id;
        screenshotUrl = `/api/artifacts/${art.id}`;
      }
    }
  } catch {
    // Ignore screenshot errors if page crashed
  }

  const evidence = redact(
    {
      stepIndex,
      error,
      url,
      title,
      consoleErrors: consoleErrors.slice(-20),
      trimmedDom,
      ...(screenshotUrl ? { screenshotUrl } : {}),
    },
    vaultSecrets,
  );

  return { evidence, screenshotArtifactId, screenshotUrl };
}

async function runSingleStep({
  runId,
  page,
  step,
  stepIndex,
  testId,
  baseUrl,
  vault,
  guards,
  db,
  llmOptions,
  askUserFn,
  signal,
  allowHealing,
}) {
  if (isIntentOnlyStep(step)) {
    const opRes = await runOperator({
      runId,
      page,
      goal: step.intent || step.goal || 'Complete test step',
      baseUrl,
      vault,
      guards,
      askUserFn,
      db,
      llmOptions,
      signal,
    });
    if (!opRes.ok) {
      throw new Error(opRes.summary || 'Operator failed intent step');
    }
    return {
      heals: 0,
      replacementSteps: opRes.recordedSteps.length > 0 ? opRes.recordedSteps : [step],
    };
  }

  if (step.action === 'navigate') {
    const url = resolveUrl(step.url, baseUrl);
    await executeAction(page, { ...step, url }, { vault, guards });
    return { heals: 0, replacementSteps: [{ ...step, url }] };
  }

  if (INTERACTIVE_TARGETED_ACTIONS.has(step.action) && step.target) {
    const locRes = await locateElement(page, step.target, { allowFuzzy: true });
    if (locRes.ok) {
      const chosenTarget = locRes.semanticLocator || step.target;
      await executeAction(page, { ...step, target: chosenTarget }, { vault, guards });
      return { heals: 0, replacementSteps: [step] };
    }

    if (allowHealing !== false) {
      const healed = await healLocator({
        runId,
        page,
        step,
        snapshot: locRes.snapshot,
        db,
        llmOptions,
      });
      if (healed.healed && healed.locator) {
        await executeAction(page, { ...step, target: healed.locator }, { vault, guards });
        if (db && runId) {
          await emit(
            runId,
            {
              type: 'heal',
              role: 'healer',
              payload: {
                testId,
                stepIndex,
                oldTarget: step.target,
                newTarget: healed.locator,
                ref: healed.ref,
                confidence: healed.confidence,
                reason: healed.reason,
              },
            },
            { db },
          );
        }
        return {
          heals: 1,
          replacementSteps: [{ ...step, target: healed.locator }],
        };
      }
      throw new Error(`Step ${stepIndex} locator failed: ${healed.reason}`);
    }

    throw new Error(locRes.error || `Step ${stepIndex} locator failed`);
  }

  await executeAction(page, step, { vault, guards });
  return { heals: 0, replacementSteps: [step] };
}

/**
 * Execute a single TestCase in an isolated Playwright BrowserContext using the
 * step ladder: exact locator -> fuzzy accessible-name -> LLM healer -> operator.
 */
export async function runTestCase({
  runId = null,
  testCase,
  browser,
  baseUrl = '',
  roleStorageStates = null,
  vault = null,
  guards = null,
  config = getConfig(),
  db = null,
  llmOptions = {},
  artifactsDir,
  perTestTimeoutMs = 45_000,
  allowHealing = true,
  attempt = 1,
  askUserFn = askUser,
  signal = null,
} = {}) {
  if (!testCase || !browser) {
    throw new TypeError('testCase and browser are required');
  }

  const testId = testCase.localId || testCase.local_id || testCase.id;
  const dbTestCaseId = testCase.dbId || (typeof testCase.id === 'string' && testCase.id.includes('-') ? testCase.id : null);
  const role = testCase.preconditions?.role || 'anonymous';
  const storageState = roleStorageStates?.get ? roleStorageStates.get(role) : roleStorageStates?.[role];
  const vaultSecrets = vault?.listValues ? vault.listValues() : [];
  const startedAt = Date.now();

  if (db && runId) {
    await emit(
      runId,
      {
        type: 'test_start',
        role: 'executor',
        payload: { testId, title: testCase.title, requirementId: testCase.requirementId || testCase.requirement_id || null },
      },
      { db },
    );
  }

  let roleCtx = null;
  const consoleErrors = [];
  let page;
  let heals = 0;
  let failedStep = null;
  let stepsModified = false;
  const updatedSteps = [];

  try {
    roleCtx = await createRoleContext(browser, role, {
      config,
      storageState,
      allowPrivateTargets: config.allowPrivateTargets,
    });
    page = await roleCtx.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      consoleErrors.push(err?.message || String(err));
    });

    const executeAllSteps = async () => {
      const steps = Array.isArray(testCase.steps) ? testCase.steps : [];
      if (role !== 'anonymous' && steps[0]?.action !== 'navigate' && baseUrl) {
        await executeAction(page, { action: 'navigate', url: baseUrl, intent: 'Open site as authenticated role' }, { vault, guards });
      }

      for (let i = 0; i < steps.length; i += 1) {
        if (signal?.aborted) throw new Error('Run aborted');
        failedStep = i;
        const step = steps[i];
        const res = await runSingleStep({
          runId,
          page,
          step,
          stepIndex: i,
          testId,
          baseUrl,
          vault,
          guards,
          db,
          llmOptions,
          askUserFn,
          signal,
          allowHealing,
        });
        heals += res.heals;
        if (res.heals > 0 || isIntentOnlyStep(step)) {
          stepsModified = true;
        }
        updatedSteps.push(...res.replacementSteps);
      }
    };

    let timeoutHandle;
    try {
      await Promise.race([
        executeAllSteps(),
        new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error(`Test timed out after ${perTestTimeoutMs}ms`)), perTestTimeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timeoutHandle);
    }

    const durationMs = Date.now() - startedAt;
    if (stepsModified && db && dbTestCaseId) {
      await updateTestCaseSteps(dbTestCaseId, updatedSteps, db).catch(() => {});
    }

    let savedResult = null;
    if (db && dbTestCaseId) {
      savedResult = await insertResult(
        { testCaseId: dbTestCaseId, attempt, status: 'pass', durationMs, heals },
        db,
      );
    }
    if (db && runId) {
      await emit(
        runId,
        {
          type: 'test_pass',
          role: 'executor',
          payload: {
            testId,
            title: testCase.title,
            durationMs,
            heals,
            stepsCount: Array.isArray(testCase.steps) ? testCase.steps.length : 0,
          },
        },
        { db },
      );
    }

    return {
      testId,
      dbTestCaseId,
      testResultId: savedResult?.id || null,
      status: 'pass',
      durationMs,
      heals,
      steps: updatedSteps,
      stepsUpdated: stepsModified,
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const errorMsg = redact(err?.message || String(err), vaultSecrets);
    const ev = page
      ? await captureFailureEvidence({
          page,
          runId,
          testId,
          stepIndex: failedStep ?? 0,
          attempt,
          error: errorMsg,
          consoleErrors,
          artifactsDir: artifactsDir || config.artifactsDir,
          db,
          vaultSecrets,
        })
      : { evidence: { stepIndex: failedStep ?? 0, error: errorMsg }, screenshotArtifactId: null, screenshotUrl: null };

    let savedFailResult = null;
    if (db && dbTestCaseId) {
      savedFailResult = await insertResult(
        {
          testCaseId: dbTestCaseId,
          attempt,
          status: 'fail',
          durationMs,
          failedStep,
          error: errorMsg,
          heals,
          evidence: ev.evidence,
          screenshotArtifactId: ev.screenshotArtifactId,
        },
        db,
      );
    }
    if (db && runId) {
      await emit(
        runId,
        {
          type: 'test_fail',
          role: 'executor',
          payload: {
            testId,
            title: testCase.title,
            durationMs,
            failedStep,
            error: errorMsg,
            heals,
            stepsCount: Array.isArray(testCase.steps) ? testCase.steps.length : 0,
            ...(ev.screenshotUrl ? { screenshotUrl: ev.screenshotUrl } : {}),
          },
        },
        { db },
      );
    }

    return {
      testId,
      dbTestCaseId,
      testResultId: savedFailResult?.id || null,
      status: 'fail',
      durationMs,
      failedStep,
      error: errorMsg,
      heals,
      evidence: ev.evidence,
      screenshotArtifactId: ev.screenshotArtifactId,
    };
  } finally {
    await roleCtx?.close().catch(() => {});
  }
}

/**
 * Run a suite of TestCases with bounded concurrency (default 2) and global
 * action/time budget handling.
 */
export async function runTestSuite({
  testCases = [],
  concurrency = 2,
  signal = null,
  ensureBrowser = null,
  ...sharedOpts
} = {}) {
  const startedAt = Date.now();
  const limit = Math.max(1, Math.min(Number(concurrency) || 2, testCases.length || 1));
  const results = new Array(testCases.length);
  let cursor = 0;
  let budgetExhausted = false;
  let currentBrowser = sharedOpts.browser;

  async function worker() {
    while (cursor < testCases.length) {
      if (signal?.aborted || budgetExhausted) break;
      const idx = cursor;
      cursor += 1;
      const tc = testCases[idx];
      if (typeof currentBrowser?.isConnected === 'function' && !currentBrowser.isConnected() && typeof ensureBrowser === 'function') {
        currentBrowser = await ensureBrowser(true);
      }
      let res = await runTestCase({ ...sharedOpts, browser: currentBrowser, testCase: tc, signal });

      const crashed =
        res.status === 'fail' &&
        (/browser has been closed|Target page, context or browser/i.test(res.error || '') ||
          (typeof currentBrowser?.isConnected === 'function' && !currentBrowser.isConnected()));

      if (crashed && typeof ensureBrowser === 'function') {
        if (sharedOpts.db && sharedOpts.runId) {
          await emit(
            sharedOpts.runId,
            {
              type: 'warning',
              role: 'executor',
              payload: { kind: 'browser_recovery', testId: tc.local_id || tc.id, message: 'Browser crashed; relaunching Chromium' },
            },
            { db: sharedOpts.db },
          ).catch(() => {});
        }
        currentBrowser = await ensureBrowser(true);
        res = await runTestCase({ ...sharedOpts, browser: currentBrowser, testCase: tc, signal });
      }

      results[idx] = res;
      if (res.error && /MAX_ACTIONS_EXCEEDED|RUN_TIME_EXCEEDED|Max actions limit|exceeded max duration/i.test(res.error)) {
        budgetExhausted = true;
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));

  for (let i = 0; i < testCases.length; i += 1) {
    if (!results[i]) {
      const tc = testCases[i];
      const testId = tc.localId || tc.local_id || tc.id;
      const dbTestCaseId = tc.dbId || (typeof tc.id === 'string' && tc.id.includes('-') ? tc.id : null);
      if (sharedOpts.db && dbTestCaseId) {
        await insertResult(
          { testCaseId: dbTestCaseId, attempt: 1, status: 'skipped', durationMs: 0, error: 'Skipped due to abort or budget limit' },
          sharedOpts.db,
        );
      }
      results[i] = { testId, dbTestCaseId, status: 'skipped', durationMs: 0, heals: 0 };
    }
  }

  const passed = results.filter((r) => r.status === 'pass').length;
  const failed = results.filter((r) => r.status === 'fail').length;
  const skipped = results.filter((r) => r.status === 'skipped').length;
  const heals = results.reduce((sum, r) => sum + (r.heals || 0), 0);

  return {
    results,
    summary: {
      total: results.length,
      passed,
      failed,
      skipped,
      heals,
      durationMs: Date.now() - startedAt,
    },
  };
}
