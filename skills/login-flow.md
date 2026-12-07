---
name: login-flow
version: 1
description: How to log in, verify success, and test auth behaviour.
when: page has a password field, a redirect to a login URL, or a 401/403 response
---
- Use ask_user (kind credentials) for username/password; use placeholders {{cred.<role>.username}} and {{cred.<role>.password}} in actions. Never see or repeat real values.
- Fill username, then password, then submit via the primary button or Enter.
- Verify success: URL changed away from /login, or a logout/profile control appeared, or the login form disappeared.
- If an error message appears, report the exact text in the event and ask the user again (max 2 attempts).
- OTP/2FA prompt: ask_user kind otp. CAPTCHA: stop and ask for a test account without CAPTCHA or a saved session.
- Auth tests to plan when credentials exist: valid login, wrong password shows an error, empty fields are rejected, logout ends the session, protected page redirects when logged out.
