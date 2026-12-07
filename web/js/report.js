import {
  escapeHtml,
  ICONS,
  mountHeader,
  renderStatusBadge,
} from './common.js';

mountHeader('report');

const params = new URLSearchParams(window.location.search);
const runId = params.get('id');

const errorBanner = document.getElementById('report-error');
const urlEl = document.getElementById('report-url');
const metaLineEl = document.getElementById('report-meta-line');
const statusBadgeEl = document.getElementById('report-status-badge');
const openLiveRunEl = document.getElementById('open-live-run');
const dlJsonEl = document.getElementById('dl-json');
const dlMdEl = document.getElementById('dl-md');
const dlHtmlEl = document.getElementById('dl-html');

const kpiPagesEl = document.getElementById('kpi-pages');
const kpiTestsEl = document.getElementById('kpi-tests');
const kpiFindingsEl = document.getElementById('kpi-findings');
const kpiHealsEl = document.getElementById('kpi-heals');
const kpiCallsEl = document.getElementById('kpi-calls');
const kpiTokensEl = document.getElementById('kpi-tokens');
const breakdownEl = document.getElementById('findings-breakdown');

const findingsListEl = document.getElementById('findings-list');
const reqTbodyEl = document.getElementById('req-tbody');
const testsTbodyEl = document.getElementById('tests-tbody');
const screenshotsGridEl = document.getElementById('screenshots-grid');

const LABELS = [
  { value: 'true_bug', text: 'True Bug' },
  { value: 'false_positive', text: 'False Positive' },
  { value: 'bad_test', text: 'Bad Test' },
  { value: 'duplicate', text: 'Duplicate' },
];

function showError(msg) {
  errorBanner.innerHTML = `<div class="banner-main">${ICONS.warning}<span>${escapeHtml(msg)}</span></div>`;
  errorBanner.classList.remove('hidden');
}

function statusIconFor(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'pass' || s === 'covered_pass') return ICONS.done;
  if (s === 'fail' || s === 'error' || s === 'covered_fail' || s === 'critical' || s === 'app_bug') return ICONS.failed;
  return ICONS.warning;
}

function renderFindingCard(f) {
  const labelOptions = LABELS.map(
    (l) => `<option value="${l.value}" ${f.humanLabel === l.value ? 'selected' : ''}>${l.text}</option>`,
  ).join('');

  const currentLabelBadge = f.humanLabel
    ? `<span class="status-badge status-badge--dark">${ICONS.done}<span>Label: ${escapeHtml(f.humanLabel)}</span></span>`
    : `<span class="status-badge">${ICONS.info}<span>Unlabelled</span></span>`;

  return `
    <article class="card-soft finding-card" data-finding-id="${escapeHtml(f.id)}">
      <div class="run-bar-compact">
        <div class="run-actions">
          <span class="status-badge">${statusIconFor(f.severity)}<span>${escapeHtml(f.severity)} · ${escapeHtml(f.kind)}</span></span>
          ${f.detector ? `<span class="mono">[${escapeHtml(f.detector)}]</span>` : ''}
          ${f.requirementId ? `<span class="mono">${escapeHtml(f.requirementId)}</span>` : ''}
        </div>
        <div class="finding-label-badge">${currentLabelBadge}</div>
      </div>
      <h3 class="finding-title">${escapeHtml(f.title)}</h3>
      ${f.pageUrl ? `<div class="mono hint">Page: ${escapeHtml(f.pageUrl)}</div>` : ''}
      ${f.explanation ? `<p class="finding-desc">${escapeHtml(f.explanation)}</p>` : ''}
      <form class="finding-label-form" data-finding-id="${escapeHtml(f.id)}">
        <select class="input input-sm finding-label-select" aria-label="Label finding">
          <option value="">-- Select verdict --</option>
          ${labelOptions}
        </select>
        <input
          class="input input-sm finding-note-input"
          type="text"
          placeholder="Optional note..."
          value="${escapeHtml(f.humanNote || '')}"
          aria-label="Finding note"
        />
        <button class="btn btn-sm" type="submit">Save Label</button>
        <span class="mono finding-save-status" aria-live="polite"></span>
      </form>
    </article>
  `;
}

function bindLabelForms() {
  findingsListEl.querySelectorAll('.finding-label-form').forEach((form) => {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const findingId = form.dataset.findingId;
      const select = form.querySelector('.finding-label-select');
      const noteInput = form.querySelector('.finding-note-input');
      const statusEl = form.querySelector('.finding-save-status');
      const card = form.closest('.finding-card');
      const badgeWrap = card?.querySelector('.finding-label-badge');

      const humanLabel = select?.value;
      if (!humanLabel) {
        statusEl.textContent = 'Choose a label first';
        return;
      }

      statusEl.textContent = 'Saving...';
      try {
        const res = await fetch(`/api/findings/${encodeURIComponent(findingId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            humanLabel,
            humanNote: noteInput?.value?.trim() || null,
          }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          statusEl.textContent = body.error || `Error (${res.status})`;
          return;
        }
        if (badgeWrap) {
          badgeWrap.innerHTML = `<span class="status-badge status-badge--dark">${ICONS.done}<span>Label: ${escapeHtml(humanLabel)}</span></span>`;
        }
        statusEl.textContent = 'Saved';
      } catch (err) {
        statusEl.textContent = err?.message || 'Save failed';
      }
    });
  });
}

function renderReport(report) {
  const { run, summary, findings, requirementCoverage, tests, screenshots, cost } = report;

  urlEl.textContent = run.url;
  metaLineEl.textContent = `Run ID: ${run.id} · Mode: ${run.mode}${run.replayOf ? ` (replay of ${run.replayOf})` : ''}`;
  statusBadgeEl.innerHTML = renderStatusBadge(run.status);

  openLiveRunEl.href = `/run.html?id=${encodeURIComponent(run.id)}`;
  const baseReportApi = `/api/runs/${encodeURIComponent(run.id)}/report`;
  dlJsonEl.href = `${baseReportApi}?format=json`;
  dlMdEl.href = `${baseReportApi}?format=md`;
  dlHtmlEl.href = `${baseReportApi}?format=html`;

  kpiPagesEl.textContent = String(summary.pagesVisited ?? 0);
  kpiTestsEl.textContent = `${summary.passed ?? 0}/${summary.testsTotal ?? 0}`;
  kpiFindingsEl.textContent = String(summary.findingsTotal ?? 0);
  kpiHealsEl.textContent = String(summary.heals ?? 0);
  kpiCallsEl.textContent = String(cost.totalCalls ?? 0);
  kpiTokensEl.textContent = String(cost.totalTokens ?? 0);

  const sev = summary.findingsBySeverity || {};
  breakdownEl.textContent = `critical: ${sev.critical || 0} · major: ${sev.major || 0} · minor: ${sev.minor || 0} · info: ${sev.info || 0}`;

  if (!findings || findings.length === 0) {
    findingsListEl.innerHTML = '<p class="mono">No findings recorded for this run.</p>';
  } else {
    findingsListEl.innerHTML = findings.map(renderFindingCard).join('');
    bindLabelForms();
  }

  if (!requirementCoverage || requirementCoverage.length === 0) {
    reqTbodyEl.innerHTML = '<tr><td colspan="6" class="mono">No requirements recorded.</td></tr>';
  } else {
    reqTbodyEl.innerHTML = requirementCoverage
      .map(
        (r) => `
      <tr>
        <td class="mono">${escapeHtml(r.id)}</td>
        <td class="mono">${escapeHtml(r.source)}</td>
        <td><span class="status-badge">${statusIconFor(r.status)}<span>${escapeHtml(r.status)}</span></span></td>
        <td class="mono">${r.passed}/${r.testCount}</td>
        <td class="mono">${r.findingsCount}</td>
        <td>${escapeHtml(r.text)}</td>
      </tr>`,
      )
      .join('');
  }

  if (!tests || tests.length === 0) {
    testsTbodyEl.innerHTML = '<tr><td colspan="8" class="mono">No test cases executed.</td></tr>';
  } else {
    testsTbodyEl.innerHTML = tests
      .map(
        (t) => `
      <tr>
        <td class="mono">${escapeHtml(t.localId)}</td>
        <td>${escapeHtml(t.title)}</td>
        <td class="mono">${escapeHtml(t.requirementId || '-')}</td>
        <td class="mono">${escapeHtml(t.category || '-')}</td>
        <td><span class="status-badge">${statusIconFor(t.status)}<span>${escapeHtml(t.status)}</span></span></td>
        <td class="mono">${t.heals ?? 0}</td>
        <td class="mono">${t.durationMs !== null && t.durationMs !== undefined ? `${t.durationMs}ms` : '-'}</td>
        <td class="mono">
          ${t.screenshotUrl ? `<a href="${escapeHtml(t.screenshotUrl)}" target="_blank" rel="noopener">Screenshot</a> ` : ''}
          ${escapeHtml(t.error || '-')}
        </td>
      </tr>`,
      )
      .join('');
  }

  if (!screenshots || screenshots.length === 0) {
    screenshotsGridEl.innerHTML = '<p class="mono">No screenshots recorded.</p>';
  } else {
    screenshotsGridEl.innerHTML = screenshots
      .map(
        (s) => `
      <figure class="shot-card">
        <a href="${escapeHtml(s.url)}" target="_blank" rel="noopener">
          <img src="${escapeHtml(s.url)}" alt="${escapeHtml(s.path)}" loading="lazy" />
        </a>
        <figcaption class="mono hint">${escapeHtml(s.path)}</figcaption>
      </figure>`,
      )
      .join('');
  }
}

async function loadReport() {
  if (!runId) {
    showError('Missing ?id=<runId> in URL.');
    return;
  }
  try {
    const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/report`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      showError(body.error || `Failed to load report (${res.status})`);
      return;
    }
    renderReport(body);
  } catch (err) {
    showError(err?.message || 'Network error while loading report');
  }
}

loadReport();
