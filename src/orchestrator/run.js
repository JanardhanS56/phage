import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { createRunGuards } from '../browser/guards.js';
import { captureScreenshot, createRoleContext, launchBrowser } from '../browser/session.js';
import { bindVaultRedaction, createVault } from '../browser/vault.js';
import { getConfig } from '../config.js';
import { getPool } from '../db/pool.js';
import {
  getRun,
  insertArtifact,
  insertTestCase,
  listSpecs,
  listTestCases,
  updateRun,
} from '../db/repo.js';
import { runTestSuite } from '../executor/run-test.js';
import { crawlSite } from '../explorer/crawl.js';
import { buildSiteMap } from '../explorer/sitemap.js';
import { logger } from '../logger.js';
import { generatePlan } from '../planner/plan.js';
import { buildReports } from '../report/build.js';
import { assertSafeTargetUrl } from '../security/ssrf.js';
import { triageFailures } from '../triage/triage.js';
import {
  askUser,
  clearRunVault,
  getPendingAsk,
  registerRunVault,
  resetAskState,
  submitUserAnswer,
  triggerTestAsk,
} from './ask.js';
import { classifyNavigationError } from './errors.js';
import { emit } from './events.js';
import { STATES, transition } from './states.js';

export { askUser, getPendingAsk, submitUserAnswer, triggerTestAsk };

function createAbortError(message = 'Run cancelled') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

async function runInspectHook({ run, runId, state, signal, db, config, inspectPage, runLogger }) {
  await emit(
    runId,
    { type: 'intent', role: 'explorer', payload: { text: 'Open target URL and capture snapshot', url: run.url } },
    { db },
  );

  const pageData = await inspectPage({ url: run.url, runId, config, signal });
  throwIfAborted(signal);

  await emit(
    runId,
    { type: 'action', role: 'explorer', payload: { action: 'navigate', url: run.url } },
    { db },
  );

  let artifact = null;
  if (pageData.screenshotRelativePath) {
    artifact = await insertArtifact(
      {
        runId,
        kind: 'screenshot',
        path: pageData.screenshotRelativePath,
        bytes: pageData.screenshotBytes ?? null,
      },
      db,
    );
  }

  await emit(
    runId,
    {
      type: 'observation',
      role: 'explorer',
      payload: {
        url: pageData.finalUrl,
        title: pageData.title,
        snapshotExcerpt: pageData.snapshotExcerpt,
        ...(artifact ? { artifactId: artifact.id, screenshotUrl: `/api/artifacts/${artifact.id}` } : {}),
      },
    },
    { db },
  );

  const nextState = await transition(runId, STATES.EXPLORE, {
    fromState: state,
    role: 'explorer',
    message: `Captured ${pageData.finalUrl}`,
    db,
  });

  const summary = {
    placeholder: true,
    finalUrl: pageData.finalUrl,
    title: pageData.title,
    pagesVisited: 1,
  };

  await updateRun(runId, { status: 'done', finishedAt: new Date(), summary }, db);
  await transition(runId, STATES.DONE, { fromState: nextState, message: 'Placeholder run complete', db });
  await emit(runId, { type: 'done', role: 'orchestrator', payload: { status: 'done', summary } }, { db });
  runLogger.info('Placeholder run finished', { finalUrl: pageData.finalUrl });
  return { status: 'done', summary };
}

async function captureInitialObservation({ browser, url, runId, config, db, storageState }) {
  const roleCtx = await createRoleContext(browser, 'observer', {
    config,
    storageState,
    allowPrivateTargets: config.allowPrivateTargets,
  });
  try {
    const page = await roleCtx.newPage();
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    } catch (err) {
      const classified = classifyNavigationError(err, { url });
      if (classified) throw new Error(classified.message);
      throw err;
    }
    const finalUrl = page.url();
    const title = await page.title().catch(() => '');
    const snapshotRaw = await page.locator('body').ariaSnapshot().catch(() => '');
    const shot = await captureScreenshot(page, {
      runId,
      name: 'screenshot-1',
      artifactsDir: config.artifactsDir,
    });
    const artifact = await insertArtifact(
      { runId, kind: 'screenshot', path: shot.relativePath, bytes: shot.bytes },
      db,
    );
    await emit(
      runId,
      {
        type: 'observation',
        role: 'explorer',
        payload: {
          url: finalUrl,
          title,
          snapshotExcerpt: String(snapshotRaw || '').slice(0, 2000),
          ...(artifact?.id ? { artifactId: artifact.id, screenshotUrl: `/api/artifacts/${artifact.id}` } : {}),
        },
      },
      { db },
    );
    return { finalUrl, title };
  } finally {
    await roleCtx.close().catch(() => {});
  }
}

/**
 * Execute a full QA run (INTAKE -> EXPLORE -> PLAN -> EXECUTE -> DONE)
 * or replay mode (INTAKE -> EXECUTE -> DONE, 0 planner calls).
 * Preserves { inspectPage } hook compatibility for unit tests.
 */
export async function executeRun(
  runId,
  { signal, db = getPool(), config = getConfig(), inspectPage = null, llmOptions = {} } = {},
) {
  const runLogger = logger.child({ runId });
  const run = await getRun(runId, db);
  if (!run) throw new Error(`Run not found: ${runId}`);
  if (run.status === 'cancelled' || signal?.aborted) {
    await updateRun(runId, { status: 'cancelled', finishedAt: new Date() }, db);
    await emit(runId, { type: 'done', role: 'orchestrator', payload: { status: 'cancelled' } }, { db });
    return { status: 'cancelled' };
  }

  let state = STATES.QUEUED;
  const vault = registerRunVault(runId, createVault());
  bindVaultRedaction(vault);
  let browser = null;

  try {
    await updateRun(runId, { status: 'running', startedAt: new Date() }, db);
    state = await transition(runId, STATES.INTAKE, {
      fromState: state,
      message: `Starting ${run.mode || 'full'} run for ${run.url}`,
      db,
    });

    throwIfAborted(signal);

    if (run.config?.testAskUser) {
      state = STATES.WAITING_USER;
      await askUser(
        runId,
        {
          kind: 'info',
          role: 'orchestrator',
          question: 'Run paused for user confirmation.',
          fields: ['note'],
        },
        { signal, db, timeoutMs: config.askUserTimeoutMs },
      );
      state = STATES.INTAKE;
    }

    if (inspectPage) {
      return await runInspectHook({ run, runId, state, signal, db, config, inspectPage, runLogger });
    }

    await assertSafeTargetUrl(run.url, { allowPrivateTargets: config.allowPrivateTargets });
    const baseOrigin = new URL(run.url).origin;
    const maxPages = run.config?.maxPages ?? config.maxPagesPerRun;
    const guards = createRunGuards({
      baseOrigin,
      allowDestructive: Boolean(run.allow_destructive),
      actionDelayMs: config.actionDelayMs,
      maxPages,
    });

    const effectiveLlmOpts = {
      mock: Boolean(config.llmMock),
      signal,
      waitOnRateLimitMs: config.llmMock ? 0 : (config.rateLimitMaxWaitMs ?? 65_000),
      ...(run.config?.forceTier ? { forceTier: run.config.forceTier } : {}),
      ...(run.config?.skipCache ? { skipCache: true } : {}),
      ...(run.config?.useSkills === false ? { noSkills: true } : {}),
      ...llmOptions,
    };

    browser = await launchBrowser({ config });
    const ensureBrowser = async (forceRelaunch = false) => {
      if (forceRelaunch || !browser || (typeof browser.isConnected === 'function' && !browser.isConnected())) {
        await browser?.close().catch(() => {});
        browser = await launchBrowser({ config });
      }
      return browser;
    };
    const roleStorageStates = new Map();
    let summary;

    if (run.mode === 'replay' || run.replay_of) {
      const sourceTests = await listTestCases(run.replay_of, db);
      const replayCases = [];
      for (const tc of sourceTests) {
        const cloned = await insertTestCase(
          {
            runId,
            localId: tc.local_id,
            requirementId: tc.requirement_id ?? null,
            title: tc.title,
            category: tc.category ?? null,
            priority: tc.priority ?? null,
            preconditions: tc.preconditions ?? null,
            steps: tc.steps,
            origin: 'replay',
            model: null,
            promptVersion: null,
          },
          db,
        );
        replayCases.push({
          ...tc,
          id: tc.local_id,
          dbId: cloned?.id || null,
        });
      }

      const obs = await captureInitialObservation({ browser, url: run.url, runId, config, db });
      throwIfAborted(signal);

      state = await transition(runId, STATES.EXECUTE, {
        fromState: state,
        role: 'executor',
        message: `Replaying ${replayCases.length} test case(s)`,
        db,
      });

      const execRes = await runTestSuite({
        runId,
        testCases: replayCases,
        browser,
        ensureBrowser,
        baseUrl: run.url,
        roleStorageStates,
        vault,
        guards,
        config,
        db,
        llmOptions: effectiveLlmOpts,
        signal,
      });

      state = await transition(runId, STATES.TRIAGE, {
        fromState: state,
        role: 'triage',
        message: 'Triaging replay failures',
        db,
      });

      const triageRes = await triageFailures({
        runId,
        results: execRes.results,
        testCases: replayCases,
        requirements: [],
        passiveFindings: [],
        browser,
        baseUrl: run.url,
        roleStorageStates,
        vault,
        guards,
        config,
        db,
        llmOptions: effectiveLlmOpts,
        signal,
      });

      state = await transition(runId, STATES.REPORT, {
        fromState: state,
        role: 'orchestrator',
        message: 'Building QA reports',
        db,
      });

      const reportOut = await buildReports(runId, { db, config, vault });

      summary = {
        mode: 'replay',
        replayOf: run.replay_of,
        finalUrl: obs.finalUrl,
        title: obs.title,
        ...execRes.summary,
        findingsCount: triageRes.counts.total,
        triage: triageRes.counts,
        reportArtifacts: reportOut.artifacts.map((a) => ({ kind: a.kind, id: a.id, url: a.url })),
      };
    } else {
      const specRows = await listSpecs(runId, db);
      const requirements = (specRows || []).flatMap((s) => (Array.isArray(s.requirements) ? s.requirements : []));

      state = await transition(runId, STATES.EXPLORE, {
        fromState: state,
        role: 'explorer',
        message: `Exploring ${run.url}`,
        db,
      });

      const exploreCtx = await createRoleContext(browser, 'user', {
        config,
        allowPrivateTargets: config.allowPrivateTargets,
      });

      let crawl;
      try {
        crawl = await crawlSite(exploreCtx.context, run.url, {
          runId,
          maxPages,
          noPassive: Boolean(run.config?.noPassive),
          captureInitialScreenshot: true,
          vault,
          guards,
          db,
          config,
          signal,
          llmOptions: effectiveLlmOpts,
        });
        if (crawl.authenticatedRoles.length > 0) {
          const storageState = await exploreCtx.context.storageState();
          for (const authRole of crawl.authenticatedRoles) {
            roleStorageStates.set(authRole, storageState);
          }
        }
      } finally {
        await exploreCtx.close().catch(() => {});
      }

      throwIfAborted(signal);

      const obs =
        crawl.initialObservation ||
        (await captureInitialObservation({
          browser,
          url: run.url,
          runId,
          config,
          db,
          storageState: roleStorageStates.get('user'),
        }));

      const siteMap = await buildSiteMap(crawl.pages, {
        runId,
        db,
        llmOptions: effectiveLlmOpts,
      });

      if (run.mode === 'explore_only') {
        state = await transition(runId, STATES.REPORT, {
          fromState: state,
          role: 'orchestrator',
          message: 'Building QA reports',
          db,
        });
        const reportOut = await buildReports(runId, { db, config, vault });
        summary = {
          mode: 'explore_only',
          finalUrl: obs.finalUrl,
          title: obs.title,
          pagesVisited: crawl.pages.length,
          findingsCount: crawl.findings.length,
          reportArtifacts: reportOut.artifacts.map((a) => ({ kind: a.kind, id: a.id, url: a.url })),
        };
      } else {
        state = await transition(runId, STATES.PLAN, {
          fromState: state,
          role: 'planner',
          message: `Generating test plan from ${crawl.pages.length} page(s)`,
          db,
        });

        const plan = await generatePlan({
          runId,
          requirements,
          siteMap,
          roles: crawl.authenticatedRoles,
          mode: run.mode || 'full',
          maxTests: run.config?.maxTests ?? 25,
          useSkills: run.config?.useSkills !== false,
          db,
          llmOptions: effectiveLlmOpts,
        });

        throwIfAborted(signal);

        const testCases = plan.tests.map((tc, idx) => ({
          ...tc,
          dbId: plan.savedTestCases[idx]?.id || null,
        }));

        state = await transition(runId, STATES.EXECUTE, {
          fromState: state,
          role: 'executor',
          message: `Executing ${testCases.length} planned test(s)`,
          db,
        });

        const execRes = await runTestSuite({
          runId,
          testCases,
          browser,
          ensureBrowser,
          baseUrl: run.url,
          roleStorageStates,
          vault,
          guards,
          config,
          allowHealing: run.config?.noHeal ? false : run.config?.allowHealing !== false,
          db,
          llmOptions: effectiveLlmOpts,
          signal,
        });

        throwIfAborted(signal);

        state = await transition(runId, STATES.TRIAGE, {
          fromState: state,
          role: 'triage',
          message: 'Triaging failures and merging passive findings',
          db,
        });

        const triageRes = await triageFailures({
          runId,
          results: execRes.results,
          testCases,
          requirements: plan.requirements,
          passiveFindings: crawl.findings,
          browser,
          baseUrl: run.url,
          roleStorageStates,
          vault,
          guards,
          config,
          db,
          llmOptions: effectiveLlmOpts,
          signal,
        });

        throwIfAborted(signal);

        state = await transition(runId, STATES.REPORT, {
          fromState: state,
          role: 'orchestrator',
          message: 'Building QA reports',
          db,
        });

        const reportOut = await buildReports(runId, { db, config, vault });

        summary = {
          mode: run.mode || 'full',
          finalUrl: obs.finalUrl,
          title: obs.title,
          pagesVisited: crawl.pages.length,
          ...execRes.summary,
          findingsCount: triageRes.counts.total,
          triage: triageRes.counts,
          reportArtifacts: reportOut.artifacts.map((a) => ({ kind: a.kind, id: a.id, url: a.url })),
        };
      }
    }

    await updateRun(runId, { status: 'done', finishedAt: new Date(), summary }, db);
    await transition(runId, STATES.DONE, { fromState: state, message: 'Run complete', db });
    await emit(runId, { type: 'done', role: 'orchestrator', payload: { status: 'done', summary } }, { db });

    runLogger.info('Run finished', summary);
    return { status: 'done', summary };
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      await updateRun(runId, { status: 'cancelled', finishedAt: new Date() }, db);
      await emit(runId, { type: 'status', role: 'orchestrator', payload: { state: STATES.CANCELLED, message: 'Run cancelled' } }, { db });
      await emit(runId, { type: 'done', role: 'orchestrator', payload: { status: 'cancelled' } }, { db });
      return { status: 'cancelled' };
    }

    const message = err?.message || 'Run failed';
    runLogger.error('Run failed', { error: err });
    await updateRun(runId, { status: 'failed', finishedAt: new Date(), summary: { error: message } }, db);
    await emit(runId, { type: 'error', role: 'orchestrator', payload: { message } }, { db });
    await emit(runId, { type: 'done', role: 'orchestrator', payload: { status: 'failed', error: message } }, { db });
    return { status: 'failed', error: message };
  } finally {
    clearRunVault(runId);
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

export function resetRunState() {
  resetAskState();
}
