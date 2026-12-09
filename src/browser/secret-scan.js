const SECRET_PATTERNS = [
  { name: 'Groq API key', re: /\b(gsk_[A-Za-z0-9_-]{12,})\b/g },
  { name: 'API secret key (sk-)', re: /\b(sk-(?:or-v1-|ant-|proj-)?[A-Za-z0-9_-]{12,})\b/g },
  { name: 'NVIDIA API key', re: /\b(nvapi-[A-Za-z0-9_-]{12,})\b/g },
  { name: 'Google API key', re: /\b(AIza[0-9A-Za-z_-]{16,})\b/g },
  { name: 'AWS Access Key ID', re: /\b(AKIA[0-9A-Z]{16})\b/g },
  { name: 'GitHub token', re: /\b(gh[pou]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  {
    name: 'Service JWT token',
    re: /\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
  },
  {
    name: 'VITE_*KEY client bundle secret',
    re: /\b(VITE_[A-Z0-9_]*KEY)\s*[:=]\s*["'`]([^"'`\r\n]{8,})["'`]/g,
    nameGroup: 1,
    valueGroup: 2,
  },
];

/**
 * Mask a secret showing only first 4 and last 2 characters.
 * Never returns or preserves the full secret.
 * @param {string} value
 * @returns {string}
 */
export function maskSecret(value) {
  const s = String(value || '');
  if (s.length <= 6) {
    return `${s.slice(0, 2)}***`;
  }
  return `${s.slice(0, 4)}***${s.slice(-2)}`;
}

/**
 * Scan raw JS/HTML script text for exposed API keys or tokens.
 * Only masked previews (first 4 + last 2 chars) appear in returned findings.
 * @param {string} text
 * @param {string} [sourceLabel]
 */
export function scanTextForSecrets(text, sourceLabel = 'inline script') {
  if (!text || typeof text !== 'string') return [];
  const findings = [];
  const seen = new Set();

  for (const spec of SECRET_PATTERNS) {
    spec.re.lastIndex = 0;
    let match;
    while ((match = spec.re.exec(text)) !== null) {
      const value = match[spec.valueGroup ?? 1];
      if (!value) continue;
      const envName = spec.nameGroup ? match[spec.nameGroup] : null;
      const masked = maskSecret(value);
      const dedupeKey = `${spec.name}|${masked}|${sourceLabel}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const label = envName ? `${spec.name} (${envName})` : spec.name;
      findings.push({
        kind: 'passive',
        detector: 'secret_leak',
        severity: 'critical',
        title: `Exposed ${label} (${masked}) in ${sourceLabel}`,
        explanation: `Detected ${label} matching ${masked} inside ${sourceLabel}. Move secrets to server-side env vars and rotate the key.`,
        masked,
        source: sourceLabel,
      });
    }
  }

  return findings;
}

/**
 * Scan inline <script> tags and same-origin JS bundles on a Playwright Page.
 * Never stores or emits full secret values.
 * @param {import('playwright').Page} page
 * @param {{ maxScripts?: number, fetchScript?: (url: string) => Promise<string | null> }} [options]
 */
export async function scanPageSecrets(page, options = {}) {
  const maxScripts = options.maxScripts ?? 30;
  const pageUrl = page.url();
  let pageOrigin = '';
  try {
    pageOrigin = new URL(pageUrl).origin;
  } catch {
    return [];
  }

  const scripts = await page
    .locator('script')
    .evaluateAll((els) =>
      els.map((el) => ({
        src: el.getAttribute('src') || '',
        inline: el.textContent || '',
      })),
    )
    .catch(() => []);

  const findings = [];
  const seenUrls = new Set();
  const sharedScanned = options.scannedScriptUrls instanceof Set ? options.scannedScriptUrls : null;

  for (let i = 0; i < scripts.length; i += 1) {
    const item = scripts[i];
    if (item.inline && item.inline.trim()) {
      for (const f of scanTextForSecrets(item.inline, `inline script #${i + 1}`)) {
        findings.push({
          kind: f.kind,
          detector: f.detector,
          severity: f.severity,
          title: f.title,
          explanation: f.explanation,
          pageUrl,
        });
      }
    }

    if (item.src && seenUrls.size < maxScripts) {
      let resolvedUrl;
      try {
        resolvedUrl = new URL(item.src, pageUrl);
      } catch {
        continue;
      }
      if (resolvedUrl.origin !== pageOrigin) continue;
      const href = resolvedUrl.toString();
      if (seenUrls.has(href) || sharedScanned?.has(href)) continue;
      seenUrls.add(href);
      sharedScanned?.add(href);

      try {
        let body = null;
        if (options.fetchScript) {
          body = await options.fetchScript(href);
        } else {
          const res = await page.request.get(href, { timeout: 5_000 });
          if (res.ok()) {
            body = await res.text();
          }
        }
        if (body) {
          for (const f of scanTextForSecrets(body, resolvedUrl.pathname || href)) {
            findings.push({
              kind: f.kind,
              detector: f.detector,
              severity: f.severity,
              title: f.title,
              explanation: f.explanation,
              pageUrl,
            });
          }
        }
      } catch {
        // Ignore transient script fetch failures; request/HTTP detectors handle 404/network errors.
      }
    }
  }

  return findings;
}
