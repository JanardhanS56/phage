import { captureScreenshot, createRoleContext } from '../browser/session.js';
import { attachDetectors, collectFindings } from '../browser/detectors.js';
import { checkOrigin, createRunGuards, isDestructiveAction } from '../browser/guards.js';
import { captureSnapshot } from '../browser/snapshot.js';
import { createVault } from '../browser/vault.js';
import { getConfig } from '../config.js';
import { redact } from '../db/redact.js';
import { insertArtifact, insertFinding, upsertSitePage } from '../db/repo.js';
import { getRunVault, registerRunVault } from '../orchestrator/ask.js';
import { classifyNavigationError, detectBotBlockSignals } from '../orchestrator/errors.js';
import { emit } from '../orchestrator/events.js';
import { dedupeFindings } from '../triage/triage.js';
import { authenticateRole } from './auth.js';
import { detectLoginWall } from './login-detect.js';

function normalizeUrl(rawUrl, currentUrl, baseOrigin) {
  try {
    const u = new URL(String(rawUrl || ''), currentUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.origin !== baseOrigin) return null;
    u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

async function extractDomMetadata(page, baseOrigin) {
  const currentUrl = page.url();
  const raw = await page
    .evaluate(() => {
      const readField = (el) => {
        const id = el.id;
        const explicitLabel = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null;
        const wrapLabel = el.closest('label');
        const label =
          el.getAttribute('aria-label') ||
          explicitLabel?.textContent?.trim() ||
          wrapLabel?.textContent?.trim() ||
          '';
        return {
          tag: el.tagName.toLowerCase(),
          name: el.getAttribute('name') || null,
          type: (el.getAttribute('type') || el.tagName.toLowerCase()).toLowerCase(),
          label: label.slice(0, 80),
          placeholder: el.getAttribute('placeholder') || null,
          required: el.hasAttribute('required'),
        };
      };

      const forms = [...document.querySelectorAll('form')].map((form) => ({
        id: form.id || null,
        name: form.getAttribute('name') || null,
        action: form.getAttribute('action') || '',
        method: (form.getAttribute('method') || 'get').toLowerCase(),
        fields: [...form.querySelectorAll('input, select, textarea')]
          .filter((el) => (el.getAttribute('type') || '').toLowerCase() !== 'hidden')
          .map(readField),
      }));

      // Modern SPAs (React/Next/Vue) often render inputs outside <form> tags.
      const standaloneFields = [...document.querySelectorAll('input, select, textarea')]
        .filter((el) => !el.closest('form') && (el.getAttribute('type') || '').toLowerCase() !== 'hidden')
        .map(readField);
      if (standaloneFields.length > 0) {
        forms.push({
          id: null,
          name: 'standalone-controls',
          action: '',
          method: 'spa',
          synthetic: true,
          fields: standaloneFields,
        });
      }

      const hrefs = [...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href') || '');
      const buttons = [
        ...document.querySelectorAll('button, [role="tab"], [role="button"], input[type="submit"], input[type="button"]'),
      ].map((b) => ({
        text: (b.innerText || b.getAttribute('aria-label') || b.getAttribute('value') || '').trim().slice(0, 80),
        role: b.getAttribute('role') || 'button',
        type: b.getAttribute('type') || 'button',
      }));
      return { forms, hrefs, buttons };
    })
    .catch(() => ({ forms: [], hrefs: [], buttons: [] }));

  const links = [];
  const seen = new Set();
  for (const href of raw.hrefs) {
    if (!href || href.startsWith('#') || /^(mailto|tel|javascript|data):/i.test(href.trim())) {
      continue;
    }
    const norm = normalizeUrl(href, currentUrl, baseOrigin);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      links.push(norm);
    }
  }

  return {
    forms: raw.forms,
    links,
    buttons: raw.buttons,
  };
}

function summarizeAriaText(snapshot) {
  const lines = (snapshot?.refs || []).slice(0, 100).map(
    (r) => `- ${r.role}${r.name ? ` "${r.name}"` : ''}${r.inputType ? ` [${r.inputType}]` : ''}`,
  );
  return lines.join('\n');
}

function buildPageControls(snapshot, meta) {
  const seen = new Set();
  const controls = [];
  for (const r of snapshot?.refs || []) {
    if (!r?.role) continue;
    const name = String(r.name || '').trim();
    if (!name && r.role === 'heading') continue;
    const key = `${r.role}::${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    controls.push({
      role: r.role,
      ...(name ? { name } : {}),
      ...(r.inputType ? { inputType: r.inputType } : {}),
    });
    if (controls.length >= 40) return controls;
  }
  for (const b of meta?.buttons || []) {
    const name = String(b?.text || '').trim();
    if (!name) continue;
    const role = b.role || 'button';
    const key = `${role}::${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    controls.push({ role, name });
    if (controls.length >= 40) break;
  }
  return controls;
}

/**
 * BFS same-origin website crawl respecting MAX_PAGES_PER_RUN and safety guards.
 * Runs passive detectors per page, detects login walls + authenticates via ask_user/vault,
 * persists site_pages/findings, and emits page_visited + form_discovered events.
 */
export async function crawlSite(contextOrBrowser, startUrl, options = {}) {
  const cfg = options.config || getConfig();
  const baseOrigin = options.baseOrigin || new URL(startUrl).origin;
  const maxPages = options.maxPages ?? cfg.maxPagesPerRun;
  const runId = options.runId || null;
  const db = options.db || null;
  const signal = options.signal || null;

  const vault =
    options.vault ||
    (runId ? getRunVault(runId) || registerRunVault(runId) : createVault());

  const guards =
    options.guards ||
    createRunGuards({
      baseOrigin,
      maxPages,
      actionDelayMs: options.actionDelayMs ?? cfg.actionDelayMs,
      allowDestructive: options.allowDestructive ?? false,
    });

  let roleCtx;
  let ownsRoleCtx = false;
  if (typeof contextOrBrowser?.newPage === 'function' && !contextOrBrowser?.contexts) {
    roleCtx = contextOrBrowser;
  } else {
    roleCtx = await createRoleContext(contextOrBrowser, options.authRole || 'user', {
      allowPrivateTargets: options.allowPrivateTargets ?? cfg.allowPrivateTargets,
      config: cfg,
    });
    ownsRoleCtx = true;
  }

  let page = null;
  let attached = null;
  let lastMainStatus = null;

  const openCrawlPage = async () => {
    if (attached) attached.detach();
    if (page && !page.isClosed()) await page.close().catch(() => {});
    page = await roleCtx.newPage();
    lastMainStatus = null;
    page.on('response', (res) => {
      try {
        const req = res.request();
        if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
          lastMainStatus = res.status();
        }
      } catch {
        // ignore detached frame
      }
    });
    attached = attachDetectors(page, { baseOrigin });
  };

  await openCrawlPage();

  const startNorm = normalizeUrl(startUrl, startUrl, baseOrigin) || startUrl;
  const queue = [{ url: startNorm, depth: 0 }];
  const queued = new Set([startNorm]);
  const visited = new Set();
  const pages = [];
  const allFindings = [];
  const loginWalls = [];
  const authenticatedRoles = new Set();
  const authRole = options.authRole || 'user';
  let authAttempted = false;
  let initialObservation = null;
  const sharedDetectorOptions = {
    scannedScriptUrls: new Set(),
    checkedLinks: new Map(),
    ...(options.detectorOptions || {}),
  };

  try {
    while (queue.length > 0 && visited.size < maxPages) {
      if (signal?.aborted) break;

      const item = queue.shift();
      const targetNorm = normalizeUrl(item.url, startNorm, baseOrigin);
      if (!targetNorm || visited.has(targetNorm)) continue;

      guards.recordPageVisit(targetNorm);
      visited.add(targetNorm);
      lastMainStatus = null;
      attached.reset();

      let response = null;
      try {
        response = await page.goto(targetNorm, { waitUntil: 'domcontentloaded', timeout: 15_000 });
        await page.waitForLoadState('load', { timeout: 1000 }).catch(() => {});
        await page.waitForLoadState('networkidle', { timeout: 1500 }).catch(() => {});
      } catch (err) {
        const errText = err?.message || '';
        const isPageCrash = /page crashed|target.*closed|browser has been closed/i.test(errText) || page.isClosed();
        if (isPageCrash) {
          await openCrawlPage().catch(() => {});
        }
        const classified = classifyNavigationError(err, { url: targetNorm });
        const msg = classified?.message || errText || `Failed to load ${targetNorm}`;
        if (runId && db) {
          await emit(
            runId,
            {
              type: 'warning',
              role: 'explorer',
              payload: { kind: classified?.kind || 'navigation_error', url: targetNorm, message: msg },
            },
            { db },
          ).catch(() => {});
        }
        if (pages.length === 0 && queue.length === 0) {
          throw new Error(msg);
        }
        continue;
      }

      let finalUrl = page.url();
      if (!checkOrigin(finalUrl, baseOrigin).allowed) continue;

      let snapshot = await captureSnapshot(page);
      const excerptTrim = String(snapshot.textExcerpt || '').trim();
      if (
        snapshot.refs.length === 0 ||
        /^(loading|please wait|initializing)[.…\s]*$/i.test(excerptTrim)
      ) {
        await page
          .waitForFunction(
            () => {
              const t = (document.body?.innerText || '').trim();
              return t.length > 20 && !/^(loading|please wait|initializing)[.…\s]*$/i.test(t);
            },
            { timeout: 2000 },
          )
          .catch(() => {});
        snapshot = await captureSnapshot(page);
      }
      let meta = await extractDomMetadata(page, baseOrigin);
      const statusCode = response?.status?.() ?? lastMainStatus;

      const botBlock = detectBotBlockSignals({
        statusCode,
        title: snapshot.title,
        bodyText: snapshot.textExcerpt,
      });

      let loginCheck = botBlock.blocked
        ? { isLoginWall: false, reasons: [], hasSignup: false, hasForgotPassword: false }
        : await detectLoginWall(page, {
            response,
            statusCode,
            snapshot,
            requestedUrl: targetNorm,
          });

      if (loginCheck.isLoginWall) {
        loginWalls.push({ requestedUrl: targetNorm, url: finalUrl, ...loginCheck });

        const canAuth =
          options.autoAuth !== false &&
          !authAttempted &&
          !authenticatedRoles.has(authRole) &&
          (options.onLoginWall || options.askUserFn || runId);

        if (canAuth) {
          authAttempted = true;
          const authRes = options.onLoginWall
            ? await options.onLoginWall({
                url: finalUrl,
                requestedUrl: targetNorm,
                loginCheck,
                page,
                snapshot,
              })
            : await authenticateRole({
                runId,
                page,
                roleContext: roleCtx,
                role: authRole,
                vault,
                guards,
                askUserFn: options.askUserFn,
                db,
                llmOptions: options.llmOptions,
                signal,
              });

          if (authRes?.authenticated) {
            authenticatedRoles.add(authRole);
            const postAuthUrl = normalizeUrl(page.url(), baseOrigin, baseOrigin);
            if (postAuthUrl && postAuthUrl !== targetNorm) {
              visited.add(normalizeUrl(finalUrl, baseOrigin, baseOrigin) || finalUrl);
              // Re-visit originally requested protected URL if login redirected elsewhere
              if (!queued.has(targetNorm) || postAuthUrl !== targetNorm) {
                visited.delete(targetNorm);
                queue.unshift({ url: targetNorm, depth: item.depth });
              }
            }
            finalUrl = page.url();
            snapshot = await captureSnapshot(page);
            meta = await extractDomMetadata(page, baseOrigin);
            loginCheck = await detectLoginWall(page, { snapshot, requestedUrl: finalUrl });
          }
        }
      }

      const pageFindings = options.noPassive ? [] : await collectFindings(page, sharedDetectorOptions);
      if (botBlock.blocked) {
        const blockMsg = `Automated access was blocked at ${finalUrl} (${botBlock.reason}).`;
        pageFindings.push({
          kind: 'passive',
          detector: 'bot_block',
          severity: 'info',
          title: 'Target site blocked automated browser (anti-bot/WAF)',
          explanation: blockMsg,
          pageUrl: finalUrl,
        });
        if (runId && db) {
          await emit(
            runId,
            {
              type: 'warning',
              role: 'explorer',
              payload: { kind: 'bot_blocked', url: finalUrl, message: blockMsg },
            },
            { db },
          ).catch(() => {});
        }
      }
      allFindings.push(...pageFindings);

      const finalNorm = normalizeUrl(finalUrl, finalUrl, baseOrigin);
      if (finalNorm) visited.add(finalNorm);

      const pageRecord = {
        url: finalUrl,
        title: snapshot.title,
        depth: item.depth,
        requiresAuth: loginCheck.isLoginWall,
        ariaSnapshot: summarizeAriaText(snapshot),
        controls: buildPageControls(snapshot, meta),
        snapshot,
        forms: meta.forms,
        links: meta.links,
        buttons: meta.buttons,
      };
      pages.push(pageRecord);

      let emittedPageVisited = false;
      if (options.captureInitialScreenshot && !initialObservation && runId && db) {
        try {
          const shot = await captureScreenshot(page, {
            runId,
            name: 'screenshot-1',
            artifactsDir: cfg.artifactsDir,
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
              payload: redact(
                {
                  kind: 'page_visited',
                  url: finalUrl,
                  title: snapshot.title,
                  depth: item.depth,
                  refsCount: snapshot.refs.length,
                  formsCount: meta.forms.length,
                  linksCount: meta.links.length,
                  requiresAuth: loginCheck.isLoginWall,
                  snapshotExcerpt: String(pageRecord.ariaSnapshot || '').slice(0, 2000),
                  ...(artifact?.id ? { artifactId: artifact.id, screenshotUrl: `/api/artifacts/${artifact.id}` } : {}),
                },
                vault.listValues(),
              ),
            },
            { db },
          );
          initialObservation = { finalUrl, title: snapshot.title, artifact };
          emittedPageVisited = true;
        } catch {
          // fallback to captureInitialObservation in orchestrator if screenshot fails
        }
      }

      if (db && runId) {
        await upsertSitePage(
          {
            runId,
            url: finalUrl,
            title: snapshot.title,
            depth: item.depth,
            requiresAuth: loginCheck.isLoginWall,
            ariaSnapshot: pageRecord.ariaSnapshot,
            forms: meta.forms,
            controls: pageRecord.controls,
            links: meta.links,
          },
          db,
        );

        if (!emittedPageVisited) {
          await emit(
            runId,
            {
              type: 'observation',
              role: 'explorer',
              payload: redact(
                {
                  kind: 'page_visited',
                  url: finalUrl,
                  title: snapshot.title,
                  depth: item.depth,
                  refsCount: snapshot.refs.length,
                  formsCount: meta.forms.length,
                  linksCount: meta.links.length,
                  requiresAuth: loginCheck.isLoginWall,
                },
                vault.listValues(),
              ),
            },
            { db },
          );
        }

        for (const form of meta.forms) {
          await emit(
            runId,
            {
              type: 'observation',
              role: 'explorer',
              payload: redact({ kind: 'form_discovered', url: finalUrl, form }, vault.listValues()),
            },
            { db },
          );
        }
      }

      // Enqueue same-origin links
      for (const link of meta.links) {
        if (!visited.has(link) && !queued.has(link) && queue.length + visited.size < maxPages * 2) {
          queued.add(link);
          queue.push({ url: link, depth: item.depth + 1 });
        }
      }

      // Bounded SPA route discovery via safe nav/tab buttons
      if (options.exploreSpaButtons !== false && visited.size + queue.length < maxPages) {
        const spaCandidates = meta.buttons
          .filter(
            (b) =>
              b.text &&
              b.type !== 'submit' &&
              !isDestructiveAction(b.text) &&
              (b.role === 'tab' || /\b(tab|view|section|users|settings|dashboard|profile|orders)\b/i.test(b.text)),
          )
          .slice(0, 3);

        for (const btn of spaCandidates) {
          if (signal?.aborted) break;
          const beforeSpa = page.url();
          try {
            await page.getByRole(btn.role === 'tab' ? 'tab' : 'button', { name: btn.text, exact: true }).first().click({ timeout: 1500 });
            await page.waitForTimeout(80);
            const afterSpa = normalizeUrl(page.url(), baseOrigin, baseOrigin);
            if (afterSpa && afterSpa !== normalizeUrl(beforeSpa, baseOrigin, baseOrigin)) {
              if (!visited.has(afterSpa) && !queued.has(afterSpa)) {
                queued.add(afterSpa);
                queue.push({ url: afterSpa, depth: item.depth + 1 });
              }
              await page.goto(finalUrl, { waitUntil: 'domcontentloaded', timeout: 5000 }).catch(() => {});
            }
          } catch {
            // Ignore non-navigable SPA buttons
          }
        }
      }
    }
  } finally {
    await page.close().catch(() => {});
    if (ownsRoleCtx) {
      await roleCtx.close().catch(() => {});
    }
  }

  const groupedFindings = dedupeFindings(allFindings);
  if (db && runId && options.persistFindings !== false) {
    for (const f of groupedFindings) {
      await insertFinding({ runId, ...f }, db);
    }
  }

  return {
    pages,
    findings: groupedFindings,
    loginWalls,
    authenticatedRoles: [...authenticatedRoles],
    initialObservation,
    stats: guards.getStats(),
  };
}
