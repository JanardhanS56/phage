import {
  escapeHtml,
  formatDurationMs,
  formatModeLabel,
  ICONS,
  mountHeader,
  renderStatusBadge,
} from './common.js';

mountHeader('ops');

const errorBanner = document.getElementById('ops-error');
const refreshBtn = document.getElementById('ops-refresh-btn');

const successEl = document.getElementById('ops-success');
const latencyEl = document.getElementById('ops-latency');
const cacheEl = document.getElementById('ops-cache');
const count429El = document.getElementById('ops-429');
const queueEl = document.getElementById('ops-queue');
const savedEl = document.getElementById('ops-saved');

const healthEl = document.getElementById('ops-health');
const rssEl = document.getElementById('ops-rss');
const heapEl = document.getElementById('ops-heap');
const runConcEl = document.getElementById('ops-run-conc');
const testConcEl = document.getElementById('ops-test-conc');
const errorsListEl = document.getElementById('ops-errors-list');

const llmTbody = document.getElementById('ops-llm-tbody');
const dailyTbody = document.getElementById('ops-daily-tbody');
const runsTbody = document.getElementById('ops-runs-tbody');

function showError(msg) {
  errorBanner.innerHTML = `<div class="banner-main">${ICONS.warning}<span>${escapeHtml(msg)}</span></div>`;
  errorBanner.classList.remove('hidden');
}

function renderHealth(health = {}) {
  const breakers = health.circuitBreakers || {};
  const keyPool = health.keyPool || {};
  const providers = Array.from(new Set([...Object.keys(keyPool), ...Object.keys(breakers)]));

  if (providers.length === 0) {
    healthEl.innerHTML = '<p class="mono">No provider keys loaded yet.</p>';
    return;
  }

  healthEl.innerHTML = providers
    .map((prov) => {
      const cb = breakers[prov] || { open: false, consecutiveFailures: 0, openRemainingMs: 0 };
      const cbBadge = cb.open
        ? `<span class="status-badge status-badge--dark">${ICONS.failed}<span>Circuit OPEN (${Math.ceil((cb.openRemainingMs || 0) / 1000)}s)</span></span>`
        : `<span class="status-badge">${ICONS.done}<span>Circuit CLOSED (fails: ${cb.consecutiveFailures || 0})</span></span>`;

      const keys = keyPool[prov] || [];
      const keyRows = keys.length
        ? keys
            .map((k) => {
              const kBadge = k.coolingDown
                ? `<span class="status-badge">${ICONS.warning}<span>Cooldown ${Math.ceil((k.cooldownRemainingMs || 0) / 1000)}s</span></span>`
                : `<span class="status-badge">${ICONS.done}<span>Ready (${k.tokens}/${k.rpm} RPM)</span></span>`;
              return `<div class="run-bar-compact" style="margin-top:6px;">
                <span class="mono">${escapeHtml(k.alias)} · calls: ${k.totalCalls} · 429s: ${k.cooldownCount}</span>
                ${kBadge}
              </div>`;
            })
            .join('')
        : '<div class="mono hint">No keys configured</div>';

      return `
        <div class="card-soft">
          <div class="run-bar-compact">
            <strong>${escapeHtml(prov.toUpperCase())}</strong>
            ${cbBadge}
          </div>
          ${keyRows}
        </div>
      `;
    })
    .join('');
}

function renderOpsSummary(s) {
  const pct = Math.round((s.runs?.successRate ?? 1) * 100);
  successEl.textContent = `${pct}%`;
  latencyEl.textContent = `${formatDurationMs(s.runs?.durationP50Ms ?? 0)} / ${formatDurationMs(s.runs?.durationP95Ms ?? 0)}`;
  cacheEl.textContent = `${Math.round((s.llm?.cacheHitRate ?? 0) * 100)}%`;
  count429El.textContent = String(s.llm?.rateLimit429Count ?? 0);
  queueEl.textContent = `${s.queue?.queuedCount ?? 0} / ${s.queue?.activeCount ?? 0}`;
  savedEl.textContent = `${s.llm?.estimatedCostSavedPct ?? 0}%`;

  rssEl.textContent = `${s.browser?.processRssMb ?? 0} MB`;
  heapEl.textContent = `${s.browser?.heapUsedMb ?? 0} MB`;
  runConcEl.textContent = String(s.browser?.maxConcurrentRuns ?? 1);
  testConcEl.textContent = String(s.browser?.executorConcurrency ?? 2);

  renderHealth(s.health);

  const errEntries = Object.entries(s.errorsByType || {});
  errorsListEl.innerHTML = errEntries.length
    ? `<ul class="muted-list">${errEntries.map(([k, v]) => `<li>${escapeHtml(k)}: <strong>${v}</strong></li>`).join('')}</ul>`
    : '<span class="mono">None recorded.</span>';

  const llmRows = s.llm?.byProviderModelKey || [];
  llmTbody.innerHTML = llmRows.length
    ? llmRows
        .map(
          (row) => `
      <tr>
        <td class="mono">${escapeHtml(row.provider)}</td>
        <td class="mono">${escapeHtml(row.model)}</td>
        <td class="mono">${escapeHtml(row.keyAlias)}</td>
        <td class="mono">${escapeHtml(row.tier)}</td>
        <td class="mono">${row.calls} (${row.okCalls} / ${row.failedCalls})</td>
        <td class="mono">${row.cacheHits}</td>
        <td class="mono">${row.tokens}</td>
      </tr>`,
        )
        .join('')
    : '<tr><td colspan="7" class="mono">No LLM calls recorded yet.</td></tr>';

  const daily = s.runs?.perDay || [];
  dailyTbody.innerHTML = daily.length
    ? daily.map((d) => `<tr><td class="mono">${escapeHtml(d.day)}</td><td class="mono">${d.count}</td></tr>`).join('')
    : '<tr><td colspan="2" class="mono">No runs yet.</td></tr>';

  const recent = s.runs?.recent || [];
  runsTbody.innerHTML = recent.length
    ? recent
        .map(
          (r) => `
      <tr>
        <td>${renderStatusBadge(r.status)}</td>
        <td class="mono">${escapeHtml(formatModeLabel(r.mode))}</td>
        <td class="mono">${escapeHtml(r.createdAt ? new Date(r.createdAt).toLocaleString() : '--')}</td>
        <td>
          <div class="run-actions">
            <a class="btn btn-secondary btn-sm" href="/api/runs/${encodeURIComponent(r.id)}/diagnostics?download=1">Diagnostics</a>
            <a class="btn btn-secondary btn-sm" href="/report.html?id=${encodeURIComponent(r.id)}">Report</a>
          </div>
        </td>
      </tr>`,
        )
        .join('')
    : '<tr><td colspan="4" class="mono">No runs recorded yet.</td></tr>';
}

async function loadOps() {
  errorBanner.classList.add('hidden');
  try {
    const res = await fetch('/api/ops/summary');
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showError(data.error || `Failed to load ops metrics (${res.status})`);
      return;
    }
    renderOpsSummary(data);
  } catch (err) {
    showError(err?.message || 'Network error while fetching ops summary');
  }
}

refreshBtn.addEventListener('click', loadOps);
loadOps();
