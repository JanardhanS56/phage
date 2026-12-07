import { escapeHtml, ICONS, PHAGE_LOGO_SVG } from './common.js';

const logoHost = document.getElementById('login-logo');
if (logoHost) {
  logoHost.innerHTML = PHAGE_LOGO_SVG;
}

const form = document.getElementById('login-form');
const errorBox = document.getElementById('login-error');
const passcodeInput = document.getElementById('passcode');
const loginBtn = document.getElementById('login-btn');

const params = new URLSearchParams(window.location.search);
const nextRaw = params.get('next') || '/';
const nextTarget = nextRaw.startsWith('/') && !nextRaw.startsWith('//') ? nextRaw : '/';

function showError(msg) {
  errorBox.innerHTML = `<div class="banner-main">${ICONS.warning}<span>${escapeHtml(msg)}</span></div>`;
  errorBox.classList.remove('hidden');
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  errorBox.classList.add('hidden');

  const passcode = passcodeInput.value;
  if (!passcode) {
    showError('Passcode is required.');
    passcodeInput.focus();
    return;
  }

  loginBtn.disabled = true;
  loginBtn.textContent = 'Checking...';

  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      showError(body.error || 'Invalid passcode');
      loginBtn.disabled = false;
      loginBtn.textContent = 'Unlock Phage';
      return;
    }
    window.location.href = nextTarget;
  } catch (err) {
    showError(err?.message || 'Network error');
    loginBtn.disabled = false;
    loginBtn.textContent = 'Unlock Phage';
  }
});
