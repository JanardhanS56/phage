import {
  escapeHtml,
  eventIcon,
  formatDuration,
  formatTime,
  ICONS,
  mountHeader,
  renderStatusBadge,
} from './common.js';

mountHeader('run');

const params = new URLSearchParams(window.location.search);
const runId = params.get('id');

const errorBanner = document.getElementById('run-error');
const runUrlEl = document.getElementById('run-url');
const runIdLineEl = document.getElementById('run-id-line');
const statusBadgeEl = document.getElementById('run-status-badge');
const reportLinkEl = document.getElementById('report-link');
const diagnosticsLinkEl = document.getElementById('diagnostics-link');
const cancelBtn = document.getElementById('cancel-btn');
const testAskBtn = document.getElementById('test-ask-btn');
const streamStateEl = document.getElementById('stream-state');
const logConsoleEl = document.getElementById('log-console');
const screenshotFrameEl = document.getElementById('screenshot-frame');
const observationCaptionEl = document.getElementById('observation-caption');
const snapshotExcerptEl = document.getElementById('snapshot-excerpt');

const pinnedAskEl = document.getElementById('pinned-ask');
const pinnedAskTextEl = document.getElementById('pinned-ask-text');
const openAskBtn = document.getElementById('open-ask-btn');
const askBackdropEl = document.getElementById('ask-backdrop');
const askModalEl = document.getElementById('ask-modal');
const askTitleEl = document.getElementById('ask-modal-title');
const askQuestionEl = document.getElementById('ask-question');
const askFieldsEl = document.getElementById('ask-fields');
const askFormEl = document.getElementById('ask-form');
const askDismissBtn = document.getElementById('ask-dismiss-btn');

const statEventsEl = document.getElementById('stat-events');
const statActionsEl = document.getElementById('stat-actions');
const statLlmEl = document.getElementById('stat-llm');
const statTokensEl = document.getElementById('stat-tokens');
const statElapsedEl = document.getElementById('stat-elapsed');
const statModeEl = document.getElementById('stat-mode');

let currentRun = null;
let currentFilter = 'all';
let currentPendingAsk = null;
let eventSource = null;
let elapsedTimer = null;
const allEvents = [];
const seenSeqs = new Set();

function showError(msg) {
  errorBanner.innerHTML = `<div class="banner-main">${ICONS.warning}<span>${escapeHtml(msg)}</span></div>`;
  errorBanner.classList.remove('hidden');
}

function clearBanner() {
  errorBanner.classList.add('hidden');
  errorBanner.innerHTML = '';
}

function matchesFilter(evt, filter) {
  if (filter === 'all') return true;
  if (filter === 'actions') return ['action', 'intent', 'observation'].includes(evt.type);
  if (filter === 'findings') return ['finding', 'test_fail'].includes(evt.type);
  if (filter === 'llm') return evt.type === 'llm_call';
  if (filter === 'errors') return ['error', 'warning', 'test_fail'].includes(evt.type);
  return true;
}

function summarizePayload(evt) {
  const p = evt.payload || {};
  if (evt.type === 'status') {
    return [p.state, p.message].filter(Boolean).join(': ') || 'status update';
  }
  if (evt.type === 'intent') return p.text || p.url || 'planning next step';
  if (evt.type === 'action') return `${p.action || 'act'} ${p.url || ''}`.trim();
  if (evt.type === 'observation') return `${p.title || 'Page'} (${p.url || ''})`;
  if (evt.type === 'ask_user') return `[${p.kind || 'info'}] ${p.question || 'Input requested'}`;
  if (evt.type === 'done') return `Run ${p.status || 'done'}`;
  if (evt.type === 'error') return p.message || 'Error';
  return JSON.stringify(p);
}

function renderLog() {
  const filtered = allEvents.filter((e) => matchesFilter(e, currentFilter));
  const atBottom =
    logConsoleEl.scrollHeight - logConsoleEl.scrollTop - logConsoleEl.clientHeight < 40;

  if (filtered.length === 0) {
    logConsoleEl.innerHTML = '<div class="mono">No matching events yet.</div>';
    return;
  }

  logConsoleEl.innerHTML = filtered
    .map((evt) => {
      const rolePart = evt.role ? ` (${evt.role})` : '';
      return `
        <div class="log-row">
          <span class="log-seq">#${evt.seq}</span>
          <span class="log-time">${escapeHtml(formatTime(evt.ts))}</span>
          <span class="log-type">${eventIcon(evt.type)}<span>${escapeHtml(evt.type)}</span></span>
          <div class="log-msg">
            <div>${escapeHtml(summarizePayload(evt))}${escapeHtml(rolePart)}</div>
          </div>
        </div>
      `;
    })
    .join('');

  if (atBottom) {
    logConsoleEl.scrollTop = logConsoleEl.scrollHeight;
  }
}

function updateStats() {
  statEventsEl.textContent = String(allEvents.length);
  statActionsEl.textContent = String(allEvents.filter((e) => e.type === 'action').length);
  const llmCalls = allEvents.filter((e) => e.type === 'llm_call');
  statLlmEl.textContent = String(llmCalls.length);
  const totalTokens = llmCalls.reduce(
    (sum, e) => sum + Number(e.payload?.tokens || 0),
    0,
  );
  statTokensEl.textContent = String(totalTokens);
  if (currentRun) {
    statElapsedEl.textContent = formatDuration(currentRun.started_at || currentRun.created_at, currentRun.finished_at);
  }
}

function updateObservation(payload) {
  if (!payload) return;
  if (payload.screenshotUrl) {
    screenshotFrameEl.innerHTML = `<img src="${escapeHtml(payload.screenshotUrl)}" alt="Latest captured screenshot" />`;
  }
  if (payload.title || payload.url) {
    observationCaptionEl.textContent = `${payload.title || 'Untitled'} — ${payload.url || ''}`;
  }
  if (payload.snapshotExcerpt) {
    snapshotExcerptEl.textContent = payload.snapshotExcerpt;
    snapshotExcerptEl.classList.remove('hidden');
  }
}

function updateStatusUi(status) {
  if (!currentRun) return;
  currentRun.status = status;
  statusBadgeEl.innerHTML = renderStatusBadge(status);
  const terminal = ['done', 'failed', 'cancelled'].includes(status);
  cancelBtn.disabled = terminal;
}

function openAskModal(ask) {
  currentPendingAsk = ask;
  pinnedAskTextEl.textContent = `[${ask.kind || 'info'}] ${ask.question}`;
  pinnedAskEl.classList.remove('hidden');

  askTitleEl.innerHTML = `${ICONS.waiting_user}<span>Input Requested (${escapeHtml(ask.kind || 'info')})</span>`;
  askQuestionEl.textContent = ask.question || 'Please provide the requested value.';

  const fields = Array.isArray(ask.fields) && ask.fields.length ? ask.fields : ['response'];
  askFieldsEl.innerHTML = fields
    .map((field) => {
      const safeName = escapeHtml(field);
      const isSecret = /pass|secret|token|otp|pin/i.test(field);
      const inputType = isSecret ? 'password' : 'text';
      return `
        <div class="field">
          <label class="label" for="ask-field-${safeName}">${safeName}</label>
          <input class="input" id="ask-field-${safeName}" name="${safeName}" type="${inputType}" required autocomplete="off" />
        </div>
      `;
    })
    .join('');

  askBackdropEl.classList.remove('hidden');
  askModalEl.classList.remove('hidden');
  const firstInput = askFieldsEl.querySelector('input');
  firstInput?.focus();
}

function closeAskModal({ clearPinned = false } = {}) {
  askBackdropEl.classList.add('hidden');
  askModalEl.classList.add('hidden');
  if (clearPinned) {
    currentPendingAsk = null;
    pinnedAskEl.classList.add('hidden');
  }
}

function ingestEvent(evt) {
  if (!evt || seenSeqs.has(evt.seq)) return;
  seenSeqs.add(evt.seq);
  allEvents.push(evt);
  allEvents.sort((a, b) => a.seq - b.seq);

  if (evt.type === 'observation') {
    updateObservation(evt.payload);
  } else if (evt.type === 'ask_user') {
    updateStatusUi('waiting_user');
    openAskModal({
      kind: evt.payload?.kind || 'info',
      role: evt.role || 'orchestrator',
      question: evt.payload?.question || 'User input requested',
      fields: evt.payload?.fields || ['response'],
    });
  } else if (evt.type === 'status') {
    if (evt.payload?.state === 'ANSWERED') {
      closeAskModal({ clearPinned: true });
      if (evt.payload.runStatus) updateStatusUi(evt.payload.runStatus);
    } else if (evt.payload?.state === 'RATE_LIMITED') {
      showError(evt.payload.message || 'All LLM providers are rate-limited; waiting for cooldown.');
      streamStateEl.textContent = 'Waiting (rate-limited)...';
      updateStatusUi('waiting_user');
    } else if (
      ['INTAKE', 'EXPLORE', 'PLAN', 'EXECUTE', 'TRIAGE', 'REPORT', 'RESUMED', 'RUNNING'].includes(
        evt.payload?.state,
      )
    ) {
      clearBanner();
      if (!currentPendingAsk) updateStatusUi('running');
      streamStateEl.textContent = 'Stream live';
    } else if (evt.payload?.state === 'CANCELLED') {
      updateStatusUi('cancelled');
    }
  } else if (evt.type === 'llm_call' && evt.payload?.ok) {
    clearBanner();
    if (currentRun?.status === 'waiting_user' && !currentPendingAsk) {
      updateStatusUi('running');
    }
    streamStateEl.textContent = 'Stream live';
  } else if (evt.type === 'done') {
    currentRun.finished_at = evt.ts || new Date().toISOString();
    if (evt.payload?.status === 'done') clearBanner();
    updateStatusUi(evt.payload?.status || 'done');
  }

  renderLog();
  updateStats();
}

async function loadRun() {
  if (!runId) {
    showError('Missing ?id=<runId> query parameter.');
    return;
  }

  const res = await fetch(`/api/runs/${encodeURIComponent(runId)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showError(data.error || `Failed to load run (${res.status})`);
    return;
  }

  currentRun = data.run;
  runUrlEl.textContent = currentRun.url;
  runIdLineEl.textContent = `Run ID: ${currentRun.id}`;
  if (reportLinkEl) {
    reportLinkEl.href = `/report.html?id=${encodeURIComponent(currentRun.id)}`;
    reportLinkEl.classList.remove('hidden');
  }
  if (diagnosticsLinkEl) {
    diagnosticsLinkEl.href = `/api/runs/${encodeURIComponent(currentRun.id)}/diagnostics?download=1`;
    diagnosticsLinkEl.classList.remove('hidden');
  }
  statModeEl.textContent = currentRun.mode;
  updateStatusUi(currentRun.status);

  const shot = (data.artifacts || []).find((a) => a.kind === 'screenshot');
  if (shot) {
    updateObservation({ screenshotUrl: `/api/artifacts/${shot.id}` });
  }
  if (data.pendingAsk) {
    openAskModal(data.pendingAsk);
  }
  if ((currentRun.status === 'running' || currentRun.status === 'waiting_user') && data.rateLimit?.active) {
    showError(data.rateLimit.message || 'All LLM providers are rate-limited; waiting for cooldown.');
    streamStateEl.textContent = 'Waiting (rate-limited)...';
    updateStatusUi('waiting_user');
  }

  updateStats();
  if (!['done', 'failed', 'cancelled'].includes(currentRun.status)) {
    elapsedTimer = setInterval(updateStats, 1000);
  }

  connectSse();
}

function connectSse() {
  if (eventSource) eventSource.close();
  const lastSeq = allEvents.length ? allEvents[allEvents.length - 1].seq : 0;
  eventSource = new EventSource(
    `/api/runs/${encodeURIComponent(runId)}/events?since=${lastSeq}`,
  );
  streamStateEl.textContent = 'Stream live';

  eventSource.onmessage = (msg) => {
    try {
      const evt = JSON.parse(msg.data);
      ingestEvent(evt);
    } catch {
      // ignore malformed event
    }
  };

  eventSource.addEventListener('heartbeat', (msg) => {
    try {
      const data = JSON.parse(msg.data);
      streamStateEl.textContent = `Stream live · ${formatTime(data.ts)}`;
    } catch {
      streamStateEl.textContent = 'Stream live';
    }
  });

  eventSource.onerror = () => {
    streamStateEl.textContent = 'Reconnecting...';
  };
}

document.querySelectorAll('.chip[data-filter]').forEach((chip) => {
  chip.addEventListener('click', () => {
    currentFilter = chip.dataset.filter || 'all';
    document.querySelectorAll('.chip[data-filter]').forEach((c) => {
      c.setAttribute('aria-pressed', String(c === chip));
    });
    renderLog();
  });
});

cancelBtn.addEventListener('click', async () => {
  if (!runId) return;
  cancelBtn.disabled = true;
  const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST',
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    showError(body.error || 'Could not cancel run');
  }
});

testAskBtn.addEventListener('click', async () => {
  if (!runId) return;
  const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/test-ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kind: 'info',
      question: 'Test ask_user prompt: enter a short note to verify modal and DB persistence.',
      fields: ['note'],
    }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    showError(body.error || 'Could not trigger test ask_user');
  }
});

openAskBtn.addEventListener('click', () => {
  if (currentPendingAsk) openAskModal(currentPendingAsk);
});

askDismissBtn.addEventListener('click', () => closeAskModal({ clearPinned: false }));

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !askModalEl.classList.contains('hidden')) {
    closeAskModal({ clearPinned: false });
  }
});

askFormEl.addEventListener('submit', async (event) => {
  event.preventDefault();
  const formData = new FormData(askFormEl);
  const answers = {};
  for (const [k, v] of formData.entries()) {
    answers[k] = String(v);
  }

  const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/answer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ answers }),
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    showError(body.error || 'Failed to submit answer');
    return;
  }

  const body = await res.json().catch(() => ({}));
  closeAskModal({ clearPinned: true });
  if (body.runStatus) updateStatusUi(body.runStatus);
});

window.addEventListener('beforeunload', () => {
  if (eventSource) eventSource.close();
  if (elapsedTimer) clearInterval(elapsedTimer);
});

loadRun();
