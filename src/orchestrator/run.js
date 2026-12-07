import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { getConfig } from '../config.js';
import { getPool } from '../db/pool.js';
import { redact } from '../db/redact.js';
import { getRun, insertArtifact, updateRun } from '../db/repo.js';
import { logger } from '../logger.js';
import { assertSafeTargetUrl } from '../security/ssrf.js';
import { emit } from './events.js';
import {
  askUser,
  getPendingAsk,
  resetAskState,
  submitUserAnswer,
  triggerTestAsk,
} from './ask.js';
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

async function defaultInspectPage({ url, runId, config, signal }) {
  throwIfAborted(signal);
  await assertSafeTargetUrl(url, {
    allowPrivateTargets: config.allowPrivateTargets,
  });

  const launchArgs = ['--disable-dev-shm-usage'];
  if (process.env.NODE_ENV === 'production') {
    launchArgs.push('--no-sandbox', '--disable-setuid-sandbox');
  }
  const browser = await chromium.launch({
    headless: config.headless,
    args: launchArgs,
  });
  try {
    const context = await browser.newContext({
      viewport: { width: config.viewportWidth, height: config.viewportHeight },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);

    await page.route('**/*', async (route) => {
      const req = route.request();
      if (req.isNavigationRequest() || req.resourceType() === 'document') {
        try {
          await assertSafeTargetUrl(req.url(), {
            allowPrivateTargets: config.allowPrivateTargets,
          });
        } catch {
          await route.abort('blockedbyclient');
          return;
        }
      }
      await route.continue();
    });

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    throwIfAborted(signal);

    const finalUrl = page.url();
    await assertSafeTargetUrl(finalUrl, {
      allowPrivateTargets: config.allowPrivateTargets,
    });
    const title = await page.title();
    const snapshotRaw = await page.locator('body').ariaSnapshot().catch(() => '');
    const snapshotExcerpt = String(snapshotRaw || '').slice(0, 2000);

    const runDir = path.resolve(config.artifactsDir, runId);
    await fs.mkdir(runDir, { recursive: true });
    const fileName = 'screenshot-1.png';
    const fullPath = path.join(runDir, fileName);
    await page.screenshot({ path: fullPath });
    const stat = await fs.stat(fullPath);

    return {
      title,
      finalUrl,
      snapshotExcerpt,
      screenshotRelativePath: path.join(runId, fileName),
      screenshotBytes: stat.size,
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Execute a run using the Phase 2 placeholder pipeline:
 * open URL -> capture ARIA snapshot & screenshot -> emit events -> finish.
 */
export async function executeRun(
  runId,
  { signal, db = getPool(), config = getConfig(), inspectPage = defaultInspectPage } = {},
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
  try {
    await updateRun(runId, { status: 'running', startedAt: new Date() }, db);
    state = await transition(runId, STATES.INTAKE, {
      fromState: state,
      message: `Starting placeholder run for ${run.url}`,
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
          question: 'Placeholder run paused for user confirmation.',
          fields: ['note'],
        },
        { signal, db, timeoutMs: config.askUserTimeoutMs },
      );
      state = STATES.INTAKE;
    }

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

    state = await transition(runId, STATES.EXPLORE, {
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
    await transition(runId, STATES.DONE, { fromState: state, message: 'Placeholder run complete', db });
    await emit(runId, { type: 'done', role: 'orchestrator', payload: { status: 'done', summary } }, { db });

    runLogger.info('Placeholder run finished', { finalUrl: pageData.finalUrl });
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
    // Cleanup handled by ask.js when cancelled/completed
  }
}

export function resetRunState() {
  resetAskState();
}
