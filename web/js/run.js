import {
  escapeHtml,
  eventIcon,
  formatDuration,
  formatModeLabel,
  formatTime,
  ICONS,
  mountHeader,
  renderStatusBadge,
  stripAnsi,
} from './common.js';

mountHeader('run');

const params = new URLSearchParams(window.location.search);
const runId = params.get('id');
const debugMode = params.get('debug') === '1';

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
const snapshotDetailsEl = document.getElementById('snapshot-details');
const snapshotExcerptEl = document.getElementById('snapshot-excerpt');
const phaseStepperEl = document.getElementById('phase-stepper');

if (testAskBtn && debugMode) {
  testAskBtn.classList.remove('hidden');
}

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

let runStatsSnapshot = null;
let currentPhase = 'INTAKE';
const PHASE_ORDER = ['INTAKE', 'EXPLORE', 'PLAN', 'EXECUTE', 'TRIAGE', 'REPORT', 'DONE'];

function cleanUiError(text) {
  return stripAnsi(String(text || ''))
    .replace(/\s*\(org_[a-zA-Z0-9]+\)/g, '')
    .replace(/\borg_[a-zA-Z0-9]+\b/g, 'org_[redacted]')
    .trim();
}

function summarizePayload(evt) {
  const p = evt.payload || {};
  if (evt.type === 'status') {
    return cleanUiError([p.state, p.message].filter(Boolean).join(': ')) || 'status update';
  }
  if (evt.type === 'intent') return cleanUiError(p.text || p.url || 'Planning next step');
  if (evt.type === 'action') return cleanUiError(`${p.action || 'act'} ${p.url || ''}`.trim());
  if (evt.type === 'observation') {
    if (p.kind === 'form_discovered') {
      const formTitle = p.form?.action || p.form?.id || 'form';
      return `Discovered ${formTitle} on ${p.url || ''}`.trim();
    }
    const label = p.title && p.title !== 'Untitled' ? p.title : 'Page';
    return `${label} (${p.url || ''})`;
  }
  if (evt.type === 'llm_call') {
    const model = [p.provider, p.model].filter(Boolean).join('/');
    const tok = Number(p.tokens ?? (Number(p.promptTokens || 0) + Number(p.completionTokens || 0)));
    const statusText = p.ok
      ? `${p.cacheHit ? 'cache hit' : 'ok'}${tok ? ` · ${tok} tok` : ''}${p.latencyMs ? ` · ${p.latencyMs}ms` : ''}`
      : `failed: ${cleanUiError(p.error || p.status || 'error').slice(0, 120)}`;
    return `${p.role || 'llm'} (${model || 'model'}): ${statusText}`;
  }
  if (evt.type === 'test_start') {
    return `Running ${p.testId || 'test'}: ${p.title || ''}`.trim();
  }
  if (evt.type === 'test_pass') {
    const dur = p.durationMs !== undefined ? ` (${p.durationMs}ms)` : '';
    const healNote = p.heals ? ` · ${p.heals} heal(s)` : '';
    return `PASS ${p.testId || ''}: ${p.title || ''}${dur}${healNote}`.trim();
  }
  if (evt.type === 'test_fail') {
    const errText = cleanUiError(String(p.error || '').split(/\r?\nCall log:/i)[0]);
    return `FAIL ${p.testId || ''}: ${p.title || ''} — ${errText.slice(0, 160)}`.trim();
  }
  if (evt.type === 'heal') {
    return `Healed ${p.testId || ''} step ${p.stepIndex ?? ''}`.trim();
  }
  if (evt.type === 'finding') {
    return `[${p.severity || 'info'}] ${p.title || p.detector || 'Finding'}`;
  }
  if (evt.type === 'ask_user') return `[${p.kind || 'info'}] ${p.question || 'Input requested'}`;
  if (evt.type === 'done') return `Run ${p.status || 'done'}`;
  if (evt.type === 'error' || evt.type === 'warning') return cleanUiError(p.message || evt.type);
  return cleanUiError(JSON.stringify(p));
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
  statEventsEl.textContent = String(Math.max(allEvents.length, Number(runStatsSnapshot?.events || 0)));

  const actionCount = allEvents.reduce((sum, e) => {
    if (e.type === 'action') return sum + 1;
    if (e.type === 'test_pass' || e.type === 'test_fail') {
      return sum + Math.max(1, Number(e.payload?.stepsCount || 0));
    }
    if (e.type === 'observation' && e.payload?.kind === 'page_visited') return sum + 1;
    return sum;
  }, 0);
  statActionsEl.textContent = String(actionCount);

  const llmCalls = allEvents.filter((e) => e.type === 'llm_call');
  statLlmEl.textContent = String(Math.max(llmCalls.length, Number(runStatsSnapshot?.llm_calls || 0)));

  const eventTokens = llmCalls.reduce((sum, e) => {
    const p = e.payload || {};
    const t = p.tokens !== undefined
      ? Number(p.tokens || 0)
      : Number(p.promptTokens || 0) + Number(p.completionTokens || 0);
    return sum + (Number.isFinite(t) ? t : 0);
  }, 0);
  statTokensEl.textContent = String(Math.max(eventTokens, Number(runStatsSnapshot?.tokens || 0)));

  if (currentRun) {
    statElapsedEl.textContent = formatDuration(currentRun.started_at || currentRun.created_at, currentRun.finished_at);
  }
}

function updatePhaseStepper(phase) {
  if (!phaseStepperEl) return;
  const normalized = String(phase || 'INTAKE').toUpperCase();
  const idx = PHASE_ORDER.indexOf(normalized);
  if (idx === -1) return;
  currentPhase = normalized;
  phaseStepperEl.querySelectorAll('.phase-step').forEach((stepEl) => {
    const stepPhase = stepEl.dataset.phase;
    const stepIdx = PHASE_ORDER.indexOf(stepPhase);
    const isDone = normalized === 'DONE' ? stepIdx <= idx : stepIdx < idx;
    const isCurrent = normalized !== 'DONE' && stepIdx === idx;
    stepEl.classList.toggle('is-done', isDone);
    stepEl.classList.toggle('is-current', isCurrent);
    if (isCurrent) {
      stepEl.setAttribute('aria-current', 'step');
    } else {
      stepEl.removeAttribute('aria-current');
    }
  });
}

function updateObservation(payload) {
  if (!payload) return;
  if (payload.screenshotUrl) {
    screenshotFrameEl.innerHTML = `<img src="${escapeHtml(payload.screenshotUrl)}" alt="Latest captured screenshot" />`;
  }
  if (payload.title || payload.url) {
    let fallbackTitle = 'Page';
    if (!payload.title && payload.url) {
      try {
        fallbackTitle = new URL(payload.url).hostname || 'Page';
      } catch {
        fallbackTitle = 'Page';
      }
    }
    const label = payload.title || fallbackTitle;
    observationCaptionEl.textContent = payload.url ? `${label} — ${payload.url}` : label;
  }
  if (payload.snapshotExcerpt) {
    snapshotExcerptEl.textContent = payload.snapshotExcerpt;
    if (snapshotDetailsEl) snapshotDetailsEl.classList.remove('hidden');
  }
}

function updateStatusUi(status) {
  if (!currentRun) return;
  currentRun.status = status;
  statusBadgeEl.innerHTML = renderStatusBadge(status);
  const terminal = ['done', 'failed', 'cancelled'].includes(status);
  cancelBtn.disabled = terminal;
  if (reportLinkEl) {
    reportLinkEl.classList.toggle('is-pending', !terminal);
    reportLinkEl.textContent = terminal ? 'Report' : 'Report (Pending)';
    if (terminal) {
      reportLinkEl.removeAttribute('aria-disabled');
    } else {
      reportLinkEl.setAttribute('aria-disabled', 'true');
    }
  }
  if (status === 'done') updatePhaseStepper('DONE');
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
  } else if (evt.type === 'test_fail' && evt.payload?.screenshotUrl) {
    updateObservation({
      screenshotUrl: evt.payload.screenshotUrl,
      title: `Failure capture (${evt.payload.testId || 'test'})`,
      url: currentRun?.url || '',
    });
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
      if (PHASE_ORDER.includes(evt.payload?.state)) {
        updatePhaseStepper(evt.payload.state);
      }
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
  runStatsSnapshot = data.stats || null;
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
  statModeEl.textContent = formatModeLabel(currentRun.mode);
  updatePhaseStepper(currentRun.status === 'done' ? 'DONE' : currentPhase);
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
