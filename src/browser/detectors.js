import AxeBuilder from '@axe-core/playwright';
import { redact } from '../db/redact.js';
import { scanPageSecrets } from './secret-scan.js';

const ASSET_RESOURCE_TYPES = new Set(['image', 'stylesheet', 'script', 'font', 'media']);

/** @type {WeakMap<object, { findings: Array<any>, detach: () => void, reset: () => void }>} */
const pageDetectors = new WeakMap();

function safeOrigin(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function safePathname(url) {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return String(url || '');
  }
}

function dedupeFindings(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const safeItem = redact(item);
    const key = `${safeItem.detector}|${safeItem.title}|${safeItem.pageUrl || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(safeItem);
  }
  return out;
}

/**
 * Attach passive event listeners (pageerror, console.error, requestfailed, HTTP >= 400)
 * to a Playwright Page.
 * @param {import('playwright').Page} page
 * @param {{ baseOrigin?: string }} [options]
 */
export function attachDetectors(page, options = {}) {
  const existing = pageDetectors.get(page);
  if (existing) {
    existing.detach();
  }

  const findings = [];
  const getAllowedOrigin = () => options.baseOrigin || safeOrigin(page.url());

  const onPageError = (err) => {
    findings.push({
      kind: 'passive',
      detector: 'pageerror',
      severity: 'major',
      title: `Uncaught page error: ${String(err?.message || err).slice(0, 140)}`,
      explanation: String(err?.stack || err?.message || err).slice(0, 600),
      pageUrl: page.url(),
    });
  };

  const onConsole = (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    findings.push({
      kind: 'passive',
      detector: 'console_error',
      severity: 'major',
      title: `Console error: ${String(text).slice(0, 140)}`,
      explanation: String(text).slice(0, 600),
      pageUrl: page.url(),
    });
  };

  const onRequestFailed = (req) => {
    const failureText = req.failure()?.errorText || 'request failed';
    if (failureText === 'net::ERR_BLOCKED_BY_CLIENT') return;
    findings.push({
      kind: 'passive',
      detector: 'request_failed',
      severity: 'major',
      title: `Failed request (${req.resourceType()}): ${safePathname(req.url())}`,
      explanation: `${req.method()} ${req.url()} failed: ${failureText}`,
      pageUrl: page.url(),
    });
  };

  const onResponse = (res) => {
    const status = res.status();
    if (status < 400) return;

    const req = res.request();
    const resUrl = res.url();
    const expectedOrigin = getAllowedOrigin();
    if (expectedOrigin && safeOrigin(resUrl) !== expectedOrigin) return;

    const rType = req.resourceType();
    const pathLabel = safePathname(resUrl);

    if (status === 404 && ASSET_RESOURCE_TYPES.has(rType)) {
      findings.push({
        kind: 'passive',
        detector: 'asset_404',
        severity: 'major',
        title: `Asset 404 (${rType}): ${pathLabel}`,
        explanation: `HTTP 404 loading ${resUrl}. Check path casing on case-sensitive hosts and verify the asset exists.`,
        pageUrl: page.url(),
      });
      return;
    }

    if (status === 429) {
      findings.push({
        kind: 'passive',
        detector: 'rate_limit',
        severity: 'info',
        title: `Target site rate-limited requests (HTTP 429) on ${pathLabel}`,
        explanation: `Same-origin HTTP 429 for ${req.method()} ${resUrl}. Automated checks may be throttled.`,
        pageUrl: page.url(),
      });
      return;
    }

    if (status >= 500) {
      findings.push({
        kind: 'passive',
        detector: 'http_5xx',
        severity: 'critical',
        title: `HTTP ${status} on ${pathLabel}`,
        explanation: `Same-origin server error ${status} for ${req.method()} ${resUrl}.`,
        pageUrl: page.url(),
      });
      return;
    }

    findings.push({
      kind: 'passive',
      detector: 'http_4xx',
      severity: 'major',
      title: `HTTP ${status} on ${pathLabel}`,
      explanation: `Same-origin HTTP ${status} for ${req.method()} ${resUrl}.`,
      pageUrl: page.url(),
    });
  };

  page.on('pageerror', onPageError);
  page.on('console', onConsole);
  page.on('requestfailed', onRequestFailed);
  page.on('response', onResponse);

  const controller = {
    findings,
    reset() {
      findings.length = 0;
    },
    detach() {
      page.off('pageerror', onPageError);
      page.off('console', onConsole);
      page.off('requestfailed', onRequestFailed);
      page.off('response', onResponse);
      pageDetectors.delete(page);
    },
  };

  pageDetectors.set(page, controller);
  return controller;
}

async function checkBrokenImages(page) {
  const pageUrl = page.url();
  const broken = await page
    .locator('img')
    .evaluateAll((imgs) =>
      imgs
        .filter((img) => img.complete && img.naturalWidth === 0)
        .map((img) => ({
          src: img.getAttribute('src') || '',
          alt: img.getAttribute('alt') || '',
        })),
    )
    .catch(() => []);

  return broken.map((img) => ({
    kind: 'passive',
    detector: 'broken_image',
    severity: 'major',
    title: `Broken image: ${img.src || img.alt || '<unnamed>'}`,
    explanation: `Image "${img.src || '<inline>'}" rendered with naturalWidth=0 on ${pageUrl}. Check path casing on case-sensitive hosts.`,
    pageUrl,
  }));
}

async function checkDeadInternalLinks(
  page,
  { maxLinks = 30, linkConcurrency = 6, checkedLinks = null } = {},
) {
  const pageUrl = page.url();
  const pageOrigin = safeOrigin(pageUrl);
  if (!pageOrigin) return [];

  const hrefs = await page
    .locator('a[href]')
    .evaluateAll((anchors) => anchors.map((a) => a.getAttribute('href') || ''))
    .catch(() => []);

  const targets = [];
  const seen = new Set();
  for (const raw of hrefs) {
    const trimmed = raw.trim();
    if (
      !trimmed ||
      trimmed.startsWith('#') ||
      /^(mailto|tel|javascript|data):/i.test(trimmed)
    ) {
      continue;
    }
    let resolved;
    try {
      resolved = new URL(trimmed, pageUrl);
    } catch {
      continue;
    }
    if (resolved.origin !== pageOrigin) continue;
    resolved.hash = '';
    const href = resolved.toString();
    if (seen.has(href)) continue;
    seen.add(href);
    targets.push(href);
    if (targets.length >= maxLinks) break;
  }

  const cache = checkedLinks instanceof Map ? checkedLinks : null;
  const slots = new Array(targets.length).fill(null);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(Number(linkConcurrency) || 6, targets.length || 1));

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < targets.length) {
        const idx = cursor;
        cursor += 1;
        const href = targets[idx];
        let outcome = cache?.get(href) || null;
        if (!outcome) {
          try {
            let res = await page.request.head(href, { timeout: 5_000 });
            if (res.status() === 405 || res.status() === 501) {
              res = await page.request.get(href, { timeout: 5_000 });
            }
            outcome = { status: res.status() };
          } catch (err) {
            outcome = { error: err?.message || String(err) };
          }
          cache?.set(href, outcome);
        }

        if (outcome.error) {
          const cleanErr = String(outcome.error).split(/\r?\nCall log:/i)[0].trim();
          slots[idx] = {
            kind: 'passive',
            detector: 'dead_link',
            severity: 'major',
            title: `Dead internal link (unreachable): ${safePathname(href)}`,
            explanation: `Internal link ${href} on ${pageUrl} failed: ${cleanErr}`,
            pageUrl,
          };
        } else if (outcome.status === 429) {
          slots[idx] = {
            kind: 'passive',
            detector: 'rate_limit',
            severity: 'info',
            title: `Target site rate-limited link check (HTTP 429): ${safePathname(href)}`,
            explanation: `Internal link ${href} on ${pageUrl} returned HTTP 429.`,
            pageUrl,
          };
        } else if (outcome.status >= 400) {
          slots[idx] = {
            kind: 'passive',
            detector: 'dead_link',
            severity: 'major',
            title: `Dead internal link (${outcome.status}): ${safePathname(href)}`,
            explanation: `Internal link ${href} on ${pageUrl} returned HTTP ${outcome.status}.`,
            pageUrl,
          };
        }
      }
    }),
  );

  return slots.filter(Boolean);
}

async function checkAccessibility(page) {
  const pageUrl = page.url();
  try {
    const results = await new AxeBuilder({ page }).analyze();
    return (results.violations || [])
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => ({
        kind: 'passive',
        detector: 'axe',
        severity: v.impact === 'critical' ? 'critical' : 'major',
        title: `Accessibility (${v.impact}): ${v.help}`,
        explanation: `${v.description} (${v.nodes?.length || 0} node(s), rule: ${v.id}).`,
        pageUrl,
      }));
  } catch {
    return [];
  }
}

/**
 * Collect all passive findings on the current page:
 * stream events (pageerror, console.error, requestfailed, HTTP >= 400 / asset 404),
 * broken images, dead internal links, axe-core serious/critical violations, and JS secret leaks.
 * @param {import('playwright').Page} page
 * @param {{
 *   runAxe?: boolean,
 *   runLinks?: boolean,
 *   runSecretScan?: boolean,
 *   maxLinks?: number
 * }} [options]
 */
export async function collectFindings(page, options = {}) {
  const attached = pageDetectors.get(page);
  const streamFindings = attached ? [...attached.findings] : [];

  const [brokenImages, deadLinks, axeFindings, secretFindings] = await Promise.all([
    checkBrokenImages(page),
    options.runLinks !== false ? checkDeadInternalLinks(page, options) : Promise.resolve([]),
    options.runAxe !== false ? checkAccessibility(page) : Promise.resolve([]),
    options.runSecretScan !== false ? scanPageSecrets(page, options) : Promise.resolve([]),
  ]);

  return dedupeFindings([
    ...streamFindings,
    ...brokenImages,
    ...deadLinks,
    ...axeFindings,
    ...secretFindings,
  ]);
}
