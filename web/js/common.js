function svgIcon(paths, className = 'icon') {
  return `<svg class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

export const PHAGE_LOGO_SVG = `
<svg class="brand-mark" viewBox="0 0 36 36" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <polygon points="18,3 27,8 27,17 18,22 9,17 9,8" />
  <line x1="15" y1="22" x2="21" y2="22" />
  <line x1="18" y1="22" x2="18" y2="29" />
  <line x1="13" y1="29" x2="23" y2="29" />
  <polyline points="15,29 9,33 5,32" />
  <polyline points="21,29 27,33 31,32" />
  <polyline points="13,29 7,26 4,28" />
  <polyline points="23,29 29,26 32,28" />
</svg>`;

export const ICONS = {
  done: svgIcon('<circle cx="12" cy="12" r="9" fill="currentColor" fill-opacity="0.14" /><polyline points="8.5 12.5 11 15 16 9.5" />'),
  failed: svgIcon('<circle cx="12" cy="12" r="9" /><line x1="9" y1="9" x2="15" y2="15" /><line x1="15" y1="9" x2="9" y2="15" />'),
  cancelled: svgIcon('<circle cx="12" cy="12" r="9" /><line x1="8" y1="12" x2="16" y2="12" />'),
  running: svgIcon('<path d="M21 12a9 9 0 1 1-6.2-8.56" />', 'icon icon-spin'),
  queued: svgIcon('<circle cx="12" cy="12" r="9" /><polyline points="12 7 12 12 15 14" />'),
  waiting_user: svgIcon('<polygon points="12 3 22 20 2 20" /><line x1="12" y1="9" x2="12" y2="13.5" /><circle cx="12" cy="16.8" r="0.6" fill="currentColor" />'),
  warning: svgIcon('<polygon points="12 3 22 20 2 20" /><line x1="12" y1="9" x2="12" y2="13.5" /><circle cx="12" cy="16.8" r="0.6" fill="currentColor" />'),
  action: svgIcon('<polyline points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />'),
  observation: svgIcon('<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z" /><circle cx="12" cy="12" r="2.5" />'),
  llm: svgIcon('<rect x="5" y="5" width="14" height="14" rx="2" /><line x1="9" y1="9" x2="15" y2="9" /><line x1="9" y1="15" x2="13" y2="15" />'),
  info: svgIcon('<circle cx="12" cy="12" r="9" /><line x1="12" y1="11" x2="12" y2="16" /><circle cx="12" cy="8" r="0.6" fill="currentColor" />'),
  menu: svgIcon('<line x1="4" y1="7" x2="20" y2="7" /><line x1="4" y1="12" x2="20" y2="12" /><line x1="4" y1="17" x2="20" y2="17" />'),
};

export function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderStatusBadge(status) {
  const key = String(status || 'queued').toLowerCase();
  const icon = ICONS[key] || ICONS.info;
  const dark = key === 'running' || key === 'done' ? ' status-badge--dark' : '';
  return `<span class="status-badge${dark}">${icon}<span>${escapeHtml(key.replace('_', ' '))}</span></span>`;
}

export function mountHeader(activePage) {
  const host = document.getElementById('app-header');
  if (!host) return;
  host.innerHTML = `
    <a class="skip-link" href="#main-content">Skip to main content</a>
    <header class="topbar">
      <a class="brand" href="/">
        ${PHAGE_LOGO_SVG}
        <div>
          <div class="brand-title">PHAGE</div>
          <div class="brand-sub">AI QA ENGINEER</div>
        </div>
      </a>
      <button id="nav-toggle-btn" class="nav-toggle" type="button" aria-expanded="false" aria-controls="primary-nav">
        ${ICONS.menu}<span>Menu</span>
      </button>
      <nav id="primary-nav" class="nav" aria-label="Primary">
        <a class="nav-link" href="/" ${activePage === 'new' ? 'aria-current="page"' : ''}>New Run</a>
        <a class="nav-link" href="/history.html" ${activePage === 'history' ? 'aria-current="page"' : ''}>History</a>
        <a class="nav-link" href="/ops.html" ${activePage === 'ops' ? 'aria-current="page"' : ''}>Ops</a>
        <button id="lock-btn" class="nav-link hidden" type="button">Lock</button>
      </nav>
    </header>
  `;

  const navToggleBtn = document.getElementById('nav-toggle-btn');
  const primaryNav = document.getElementById('primary-nav');
  if (navToggleBtn && primaryNav) {
    navToggleBtn.addEventListener('click', () => {
      const nextOpen = !primaryNav.classList.contains('is-open');
      primaryNav.classList.toggle('is-open', nextOpen);
      navToggleBtn.setAttribute('aria-expanded', String(nextOpen));
    });
  }

  const lockBtn = document.getElementById('lock-btn');
  if (lockBtn) {
    fetch('/api/auth/status')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.enabled && data?.authenticated) {
          lockBtn.classList.remove('hidden');
          lockBtn.addEventListener('click', async () => {
            await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
            window.location.href = '/login.html';
          });
        }
      })
      .catch(() => {});
  }
}

export function formatTime(iso) {
  if (!iso) return '--:--:--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return d.toLocaleTimeString([], { hour12: false });
}

export function stripAnsi(str) {
  return String(str ?? '')
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\\u001b\[[0-9;]*[A-Za-z]/gi, '')
    .replace(/\[(?:2|22)m/g, '');
}

export function formatDurationMs(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num < 0) return '0s';
  if (num < 1000) return `${Math.round(num)}ms`;
  const sec = Math.round(num / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s === 0 ? `${m}m` : `${m}m ${s}s`;
}

export function formatModeLabel(mode) {
  const key = String(mode || '').toLowerCase();
  if (key === 'exploratory_nospec') return 'Exploratory';
  if (key === 'full') return 'Spec-Guided';
  if (key === 'replay') return 'Replay';
  if (key === 'explore_only') return 'Explore Only';
  return mode || '--';
}

export function formatDuration(startedAt, finishedAt) {
  if (!startedAt) return '0s';
  const start = new Date(startedAt).getTime();
  const end = finishedAt ? new Date(finishedAt).getTime() : Date.now();
  const sec = Math.max(0, Math.round((end - start) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

export function eventIcon(type) {
  if (type === 'done' || type === 'test_pass') return ICONS.done;
  if (type === 'error' || type === 'test_fail') return ICONS.failed;
  if (type === 'ask_user' || type === 'warning' || type === 'finding') return ICONS.warning;
  if (type === 'action') return ICONS.action;
  if (type === 'observation') return ICONS.observation;
  if (type === 'llm_call') return ICONS.llm;
  if (type === 'status') return ICONS.info;
  return ICONS.info;
}
