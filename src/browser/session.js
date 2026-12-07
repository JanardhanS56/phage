import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { getConfig } from '../config.js';
import { assertSafeTargetUrl } from '../security/ssrf.js';

export const DEFAULT_ACTION_TIMEOUT_MS = 5_000;
export const DEFAULT_NAVIGATION_TIMEOUT_MS = 15_000;

/**
 * Launch Chromium with container-safe flags and configured headless setting.
 * @param {{ headless?: boolean, args?: string[], config?: ReturnType<typeof getConfig> }} [options]
 */
export async function launchBrowser(options = {}) {
  const cfg = options.config || getConfig();
  const launchArgs = ['--disable-dev-shm-usage'];
  if (process.env.NODE_ENV === 'production') {
    launchArgs.push('--no-sandbox', '--disable-setuid-sandbox');
  }
  if (Array.isArray(options.args)) {
    launchArgs.push(...options.args);
  }
  return chromium.launch({
    headless: options.headless ?? cfg.headless,
    args: [...new Set(launchArgs)],
  });
}

/**
 * Save a PNG screenshot artifact under <artifactsDir>/<runId>/<name>.png.
 */
export async function captureScreenshot(
  page,
  { runId = 'run', name = `screenshot-${Date.now()}`, artifactsDir, fullPage = false } = {},
) {
  const cfg = getConfig();
  const baseDir = artifactsDir || cfg.artifactsDir;
  const safeName = String(name).replace(/[^a-zA-Z0-9._-]/g, '_');
  const fileName = safeName.endsWith('.png') ? safeName : `${safeName}.png`;
  const runDir = path.resolve(baseDir, String(runId));
  await fs.mkdir(runDir, { recursive: true });
  const fullPath = path.join(runDir, fileName);
  await page.screenshot({ path: fullPath, fullPage });
  const stat = await fs.stat(fullPath);
  return {
    relativePath: path.join(String(runId), fileName),
    fullPath,
    bytes: stat.size,
  };
}

/**
 * Start Playwright tracing on a role context.
 */
export async function startTrace(context, options = {}) {
  await context.tracing.start({
    screenshots: options.screenshots ?? true,
    snapshots: options.snapshots ?? true,
    sources: options.sources ?? false,
  });
}

/**
 * Stop Playwright tracing and save zip artifact under <artifactsDir>/<runId>/<name>.zip.
 */
export async function stopTrace(
  context,
  { runId = 'run', name = `trace-${Date.now()}`, artifactsDir } = {},
) {
  const cfg = getConfig();
  const baseDir = artifactsDir || cfg.artifactsDir;
  const safeName = String(name).replace(/[^a-zA-Z0-9._-]/g, '_');
  const fileName = safeName.endsWith('.zip') ? safeName : `${safeName}.zip`;
  const runDir = path.resolve(baseDir, String(runId));
  await fs.mkdir(runDir, { recursive: true });
  const fullPath = path.join(runDir, fileName);
  await context.tracing.stop({ path: fullPath });
  const stat = await fs.stat(fullPath);
  return {
    relativePath: path.join(String(runId), fileName),
    fullPath,
    bytes: stat.size,
  };
}

/**
 * Create an isolated Playwright BrowserContext for a role, with 5s action timeout,
 * configured desktop viewport, optional SSRF route guard, and artifact helpers.
 * @param {import('playwright').Browser} browser
 * @param {string} [role]
 */
export async function createRoleContext(browser, role = 'anonymous', options = {}) {
  const cfg = options.config || getConfig();
  const viewport = {
    width: options.viewportWidth ?? cfg.viewportWidth,
    height: options.viewportHeight ?? cfg.viewportHeight,
  };
  const contextOptions = {
    viewport,
    ...(options.storageState ? { storageState: options.storageState } : {}),
    ...(options.extraHTTPHeaders ? { extraHTTPHeaders: options.extraHTTPHeaders } : {}),
  };

  const context = await browser.newContext(contextOptions);
  context.setDefaultTimeout(options.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS);
  context.setDefaultNavigationTimeout(
    options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
  );

  if (options.enforceSsrf !== false) {
    const allowPrivate = options.allowPrivateTargets ?? cfg.allowPrivateTargets;
    await context.route('**/*', async (route) => {
      const req = route.request();
      if (req.isNavigationRequest() || req.resourceType() === 'document') {
        try {
          await assertSafeTargetUrl(req.url(), { allowPrivateTargets: allowPrivate });
        } catch {
          await route.abort('blockedbyclient');
          return;
        }
      }
      await route.continue();
    });
  }

  return {
    role,
    context,
    newPage: () => context.newPage(),
    captureScreenshot: (page, opts) => captureScreenshot(page, opts),
    startTrace: (opts) => startTrace(context, opts),
    stopTrace: (opts) => stopTrace(context, opts),
    close: () => context.close(),
  };
}
