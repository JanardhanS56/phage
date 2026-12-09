import { escapeHtml, ICONS, mountHeader } from './common.js';

mountHeader('new');

const form = document.getElementById('new-run-form');
const systemBanner = document.getElementById('system-banner');
const errorBox = document.getElementById('form-error');
const submitBtn = document.getElementById('submit-btn');
const urlInput = document.getElementById('url');
const urlErrorEl = document.getElementById('url-error');
const specFilesInput = document.getElementById('specFiles');
const specFilesSummaryEl = document.getElementById('spec-files-summary');
const notesInput = document.getElementById('notes');

const params = new URLSearchParams(window.location.search);
if (params.get('url')) {
  urlInput.value = params.get('url');
}
if (params.get('notes')) {
  notesInput.value = params.get('notes');
}

function showError(msg) {
  errorBox.innerHTML = `<div class="banner-main">${ICONS.warning}<span>${escapeHtml(msg)}</span></div>`;
  errorBox.classList.remove('hidden');
}

function clearError() {
  errorBox.classList.add('hidden');
  errorBox.innerHTML = '';
}

function validateUrlField() {
  const val = urlInput.value.trim();
  if (!val) {
    if (urlErrorEl) {
      urlErrorEl.innerHTML = `${ICONS.warning}<span>Target URL is required.</span>`;
      urlErrorEl.classList.remove('hidden');
    }
    urlInput.setAttribute('aria-invalid', 'true');
    return 'Target URL is required.';
  }
  try {
    const parsed = new URL(val);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Must start with http:// or https://');
    }
  } catch {
    const msg = 'Enter a valid http:// or https:// URL.';
    if (urlErrorEl) {
      urlErrorEl.innerHTML = `${ICONS.warning}<span>${escapeHtml(msg)}</span>`;
      urlErrorEl.classList.remove('hidden');
    }
    urlInput.setAttribute('aria-invalid', 'true');
    return msg;
  }
  if (urlErrorEl) {
    urlErrorEl.classList.add('hidden');
    urlErrorEl.innerHTML = '';
  }
  urlInput.removeAttribute('aria-invalid');
  return null;
}

urlInput.addEventListener('blur', () => {
  if (urlInput.value.trim()) validateUrlField();
});
urlInput.addEventListener('input', () => {
  if (urlInput.getAttribute('aria-invalid') === 'true') validateUrlField();
});

if (specFilesInput && specFilesSummaryEl) {
  specFilesInput.addEventListener('change', () => {
    const list = Array.from(specFilesInput.files || []);
    if (list.length === 0) {
      specFilesSummaryEl.textContent = '';
      return;
    }
    const kb = Math.max(1, Math.round(list.reduce((s, f) => s + (f.size || 0), 0) / 1024));
    specFilesSummaryEl.textContent = `${list.length} file(s) selected (${kb} KB)`;
  });
}

async function checkSystemStatus() {
  if (!systemBanner) return;
  try {
    const res = await fetch('/api/system/status');
    if (!res.ok) return;
    const data = await res.json();
    if (data?.needsKeyWarning && data?.message) {
      systemBanner.innerHTML = `<div class="banner-main">${ICONS.warning}<span>${escapeHtml(data.message)}</span></div>`;
      systemBanner.classList.remove('hidden');
    }
  } catch {
    // Ignore transient status fetch failure
  }
}

checkSystemStatus();

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearError();

  const urlError = validateUrlField();
  if (urlError) {
    showError(urlError);
    urlInput.focus();
    return;
  }
  const urlVal = urlInput.value.trim();

  const authChecked = document.getElementById('authorizationConfirmed').checked;
  if (!authChecked) {
    showError('Please confirm that you own or have permission to test this site.');
    document.getElementById('authorizationConfirmed').focus();
    return;
  }

  const fd = new FormData();
  fd.set('url', urlVal);
  fd.set('spec_text', document.getElementById('specText').value);
  fd.set('max_pages', document.getElementById('maxPages').value || '40');
  fd.set('notes', notesInput.value.trim());
  fd.set('allow_destructive', String(document.getElementById('allowDestructive').checked));
  fd.set('consent_training', String(document.getElementById('consentTraining').checked));
  fd.set('authorization_confirmed', 'true');

  const files = document.getElementById('specFiles').files;
  for (const file of files) {
    fd.append('specFiles', file);
  }

  submitBtn.disabled = true;
  submitBtn.textContent = 'Starting...';

  try {
    const res = await fetch('/api/runs', { method: 'POST', body: fd });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showError(data.error || `Failed to start run (${res.status})`);
      submitBtn.disabled = false;
      submitBtn.textContent = 'Start QA Run';
      return;
    }
    window.location.href = `/run.html?id=${encodeURIComponent(data.run.id)}`;
  } catch (err) {
    showError(err?.message || 'Network error while creating run');
    submitBtn.disabled = false;
    submitBtn.textContent = 'Start QA Run';
  }
});
