const LOGIN_URL_RE = /\/(login|signin|sign-in|log-in|auth|sso)\b/i;
const SIGNUP_RE = /\b(sign\s*up|register|create\s+account)\b/i;
const FORGOT_RE = /\b(forgot\s+password|reset\s+password)\b/i;
const LOGOUT_PROFILE_RE = /\b(log\s*out|sign\s*out|my\s+account|profile|dashboard)\b/i;

/**
 * Inspect a Playwright Page (and optional HTTP response/status/snapshot)
 * for login walls, sign-up links, forgot-password links, and auth indicators.
 */
export async function detectLoginWall(page, responseOrOpts = null) {
  const isResponse =
    responseOrOpts && typeof responseOrOpts.status === 'function';
  const opts = isResponse ? { response: responseOrOpts } : responseOrOpts || {};

  const statusCode =
    opts.statusCode ??
    (opts.response && typeof opts.response.status === 'function'
      ? opts.response.status()
      : null);

  const currentUrl = page.url();
  const requestedUrl = opts.requestedUrl || '';

  const passwordCount = await page
    .locator('input[type="password"]')
    .count()
    .catch(() => 0);

  const hasPasswordField =
    passwordCount > 0 ||
    Boolean(opts.snapshot?.refs?.some((r) => r.inputType === 'password'));

  const domSignals = await page
    .locator('a, button')
    .evaluateAll((els) =>
      els.slice(0, 120).map((el) => ({
        tag: el.tagName.toLowerCase(),
        text: (el.innerText || el.getAttribute('aria-label') || '').trim(),
        href: el.getAttribute('href') || '',
      })),
    )
    .catch(() => []);

  const signupTargets = [];
  const forgotPasswordTargets = [];
  let hasLogoutOrProfile = false;

  for (const el of domSignals) {
    if (SIGNUP_RE.test(el.text) || SIGNUP_RE.test(el.href)) {
      signupTargets.push({ text: el.text, href: el.href });
    }
    if (FORGOT_RE.test(el.text) || FORGOT_RE.test(el.href)) {
      forgotPasswordTargets.push({ text: el.text, href: el.href });
    }
    if (LOGOUT_PROFILE_RE.test(el.text)) {
      hasLogoutOrProfile = true;
    }
  }

  const reasons = [];
  if (hasPasswordField) reasons.push('password_field');
  if (LOGIN_URL_RE.test(currentUrl)) reasons.push('login_url');
  if (
    requestedUrl &&
    requestedUrl !== currentUrl &&
    LOGIN_URL_RE.test(currentUrl) &&
    !LOGIN_URL_RE.test(requestedUrl)
  ) {
    reasons.push('redirect_to_login');
  }
  if (statusCode === 401 || statusCode === 403) {
    reasons.push(`http_${statusCode}`);
  }

  return {
    isLoginWall: reasons.length > 0,
    reasons,
    hasPasswordField,
    loginUrl: LOGIN_URL_RE.test(currentUrl) ? currentUrl : null,
    statusCode,
    hasSignup: signupTargets.length > 0,
    signupTargets,
    hasForgotPassword: forgotPasswordTargets.length > 0,
    forgotPasswordTargets,
    hasLogoutOrProfile,
  };
}
