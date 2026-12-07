import {
  escapeHtml,
  formatDuration,
  ICONS,
  mountHeader,
  renderStatusBadge,
} from './common.js';

mountHeader('history');

const tbody = document.getElementById('runs-tbody');
const queuePill = document.getElementById('queue-pill');
const errorBox = document.getElementById('history-error');
const refreshBtn = document.getElementById('refresh-btn');

function showError(msg) {
  errorBox.innerHTML = `<div class="banner-main">${ICONS.warning}<span>${escapeHtml(msg)}</span></div>`;
  errorBox.classList.remove('hidden');
}

function formatCreated(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--';
  return d.toLocaleString();
}

async function loadRuns() {
  errorBox.classList.add('hidden');
  try {
    const res = await fetch('/api/runs?limit=50');
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showError(data.error || `Failed to load runs (${res.status})`);
      return;
    }

    const q = data.queue || { activeCount: 0, maxConcurrentRuns: 1, queuedCount: 0 };
    queuePill.textContent = `Active ${q.activeCount}/${q.maxConcurrentRuns} · Queued ${q.queuedCount}`;

    const runs = data.runs || [];
    if (runs.length === 0) {
      tbody.innerHTML =
        '<tr><td colspan="6" class="mono">No runs recorded yet. Start one from New Run.</td></tr>';
      return;
    }

    tbody.innerHTML = runs
      .map((run) => {
        const rerunUrl = `/?url=${encodeURIComponent(run.url)}`;
        return `
          <tr>
            <td>${renderStatusBadge(run.status)}</td>
            <td class="mono">${escapeHtml(run.url)}</td>
            <td class="mono">${escapeHtml(run.mode)}</td>
            <td class="mono">${escapeHtml(formatCreated(run.created_at))}</td>
            <td class="mono">${escapeHtml(formatDuration(run.started_at || run.created_at, run.finished_at))}</td>
            <td>
              <div class="run-actions">
                <a class="btn btn-sm" href="/run.html?id=${encodeURIComponent(run.id)}">Open</a>
                <a class="btn btn-secondary btn-sm" href="/report.html?id=${encodeURIComponent(run.id)}">Report</a>
                <a class="btn btn-secondary btn-sm" href="${rerunUrl}">Re-run</a>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');
  } catch (err) {
    showError(err?.message || 'Network error while fetching runs');
  }
}

refreshBtn.addEventListener('click', loadRuns);
loadRuns();
