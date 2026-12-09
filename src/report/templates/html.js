import { categorizeFindings } from '../build.js';

function escHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function statusIcon(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'pass' || s === 'done' || s === 'covered_pass') {
    return '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="8.5 12.5 11 15 16 9.5"/></svg>';
  }
  if (s === 'fail' || s === 'failed' || s === 'covered_fail' || s === 'critical' || s === 'app_bug') {
    return '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><line x1="9" y1="9" x2="15" y2="15"/><line x1="15" y1="9" x2="9" y2="15"/></svg>';
  }
  return '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 3 22 20 2 20"/><line x1="12" y1="9" x2="12" y2="13.5"/><circle cx="12" cy="16.8" r="0.6" fill="currentColor"/></svg>';
}

function renderFindingCards(list, emptyMsg) {
  if (!list.length) return `<p class="card mono">${escHtml(emptyMsg)}</p>`;
  return list
    .map(
      (f) => `
      <article class="card finding">
        <div class="row-between">
          <span class="badge">${statusIcon(f.severity)}<span>${escHtml(f.severity)} · ${escHtml(f.kind)}${f.detector ? ` (${escHtml(f.detector)})` : ''}</span></span>
          <span class="mono">${escHtml(f.requirementId || '')} ${escHtml(f.pageUrl || '')}</span>
        </div>
        <h3>${escHtml(f.title)}</h3>
        ${f.explanation ? `<p>${escHtml(String(f.explanation).split(/\r?\nCall log:/i)[0].trim())}</p>` : ''}
        ${f.humanLabel ? `<p class="mono"><strong>Label:</strong> ${escHtml(f.humanLabel)}${f.humanNote ? ` — ${escHtml(f.humanNote)}` : ''}</p>` : ''}
      </article>`,
    )
    .join('');
}

/**
 * Render a self-contained HTML report using the exact Phage palette
 * from web/styles/tokens.css (pale yellow 60% / black 30% / white 10%).
 */
export function renderHtmlReport(report) {
  const { run, summary, findings, requirementCoverage, tests, screenshots, cost } = report;
  const { bugs, accessibility, diagnostics } = categorizeFindings(findings);

  const bugCards = renderFindingCards(bugs, 'No website bugs detected.');
  const a11yCards = renderFindingCards(accessibility, 'No serious or critical accessibility violations detected.');
  const diagCards = renderFindingCards(diagnostics, 'No test or environment diagnostics recorded.');

  const reqRows = requirementCoverage.length
    ? requirementCoverage
        .map(
          (r) => `
      <tr>
        <td class="mono">${escHtml(r.id)}</td>
        <td class="mono">${escHtml(r.source)}</td>
        <td><span class="badge">${statusIcon(r.status)}<span>${escHtml(r.status)}</span></span></td>
        <td class="mono">${r.passed}/${r.testCount}</td>
        <td>${escHtml(r.text)}</td>
      </tr>`,
        )
        .join('')
    : '<tr><td colspan="5" class="mono">No requirements recorded.</td></tr>';

  const testRows = tests.length
    ? tests
        .map(
          (t) => `
      <tr>
        <td class="mono">${escHtml(t.localId)}</td>
        <td>${escHtml(t.title)}</td>
        <td class="mono">${escHtml(t.requirementId || '-')}</td>
        <td><span class="badge">${statusIcon(t.status)}<span>${escHtml(t.status)}</span></span></td>
        <td class="mono">${t.heals}</td>
        <td class="mono">${t.durationMs ?? '-'}ms</td>
        <td class="mono">${escHtml(t.error || '-')}</td>
      </tr>`,
        )
        .join('')
    : '<tr><td colspan="7" class="mono">No test cases executed.</td></tr>';

  const shotList = screenshots.length
    ? screenshots.map((s) => `<li class="mono">${escHtml(s.path)} (${s.bytes ?? 0} bytes)</li>`).join('')
    : '<li class="mono">No screenshot artifacts recorded.</li>';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Phage Report — ${escHtml(run.url)}</title>
  <style>
    :root {
      --yellow: #FFF3B0;
      --yellow-soft: #FFF8D1;
      --yellow-deep: #FFE98A;
      --black: #111111;
      --white: #FFFFFF;
      --bg: var(--yellow);
      --ink: var(--black);
      --paper: var(--white);
      --border: 2px solid var(--ink);
      --radius: 10px;
      --font-ui: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      --font-mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--ink); font-family: var(--font-ui); line-height: 1.5; }
    header { background: var(--ink); color: var(--yellow); padding: 14px 24px; border-bottom: var(--border); display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; }
    main { max-width: 1240px; margin: 0 auto; padding: 24px; display: grid; gap: 20px; }
    .grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
    .card { background: var(--paper); border: var(--border); border-radius: var(--radius); padding: 16px; }
    .soft { background: var(--yellow-soft); }
    .stat-label { font-family: var(--font-mono); font-size: 0.78rem; text-transform: uppercase; font-weight: 700; }
    .stat-val { font-family: var(--font-mono); font-size: 1.4rem; font-weight: 800; }
    .badge { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border: var(--border); border-radius: 999px; background: var(--yellow-soft); font-family: var(--font-mono); font-size: 0.78rem; font-weight: 800; text-transform: uppercase; }
    .ico { width: 15px; height: 15px; flex-shrink: 0; }
    .mono { font-family: var(--font-mono); font-size: 0.85rem; word-break: break-word; }
    .row-between { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
    .finding + .finding { margin-top: 12px; }
    table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
    th, td { text-align: left; padding: 9px 10px; border-bottom: var(--border); vertical-align: top; }
    th { background: var(--yellow-soft); font-family: var(--font-mono); font-size: 0.78rem; text-transform: uppercase; }
    h1, h2, h3 { margin: 0 0 10px; }
  </style>
</head>
<body>
  <header>
    <div><strong>PHAGE</strong> — QA Report</div>
    <div class="mono">${escHtml(run.url)} · ${escHtml(run.mode)} · ${escHtml(run.status)}</div>
  </header>
  <main>
    <section class="grid">
      <div class="card soft"><div class="stat-label">Pages Visited</div><div class="stat-val">${summary.pagesVisited}</div></div>
      <div class="card soft"><div class="stat-label">Website Bugs</div><div class="stat-val">${bugs.length}</div></div>
      <div class="card soft"><div class="stat-label">Accessibility</div><div class="stat-val">${accessibility.length}</div></div>
      <div class="card soft"><div class="stat-label">Tests Passed</div><div class="stat-val">${summary.passed}/${summary.testsTotal}</div></div>
    </section>

    <section class="card">
      <h2>Website Bugs (${bugs.length})</h2>
      ${bugCards}
    </section>

    <section class="card">
      <h2>Accessibility Issues (${accessibility.length})</h2>
      ${a11yCards}
    </section>

    ${
      diagnostics.length > 0
        ? `<details class="card">
      <summary><strong>Test &amp; Agent Diagnostics (${diagnostics.length})</strong> — test script / rate-limit notes (not website bugs)</summary>
      <div style="margin-top:12px;">${diagCards}</div>
    </details>`
        : ''
    }

    <section class="card">
      <h2>Requirement Coverage</h2>
      <table>
        <thead><tr><th>ID</th><th>Source</th><th>Status</th><th>Pass/Total</th><th>Requirement</th></tr></thead>
        <tbody>${reqRows}</tbody>
      </table>
    </section>

    <section class="card">
      <h2>Test Results</h2>
      <table>
        <thead><tr><th>ID</th><th>Title</th><th>Req</th><th>Status</th><th>Heals</th><th>Duration</th><th>Error</th></tr></thead>
        <tbody>${testRows}</tbody>
      </table>
    </section>

    <section class="card">
      <h2>Evidence Screenshots</h2>
      <ul>${shotList}</ul>
    </section>
  </main>
</body>
</html>
`;
}
