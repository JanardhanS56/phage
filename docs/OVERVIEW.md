# Phage – Problem and Solution Overview

## The Problem
Small and medium web teams ship quickly, often without dedicated QA engineers or maintained end-to-end test suites:
- Manual smoke testing before every release is slow and error-prone, so edge cases, broken assets, accessibility regressions, and auth-gated flows slip into production.
- Traditional Playwright/Cypress scripts break on minor UI text or DOM refactors and require continuous developer maintenance.
- Naive "all-LLM" browser agents are too expensive, slow, and unsafe for everyday QA: they burn large reasoning models on every DOM click, risk leaking test credentials into prompts/logs, and fail silently when rate-limited.

## The Solution: Phage
Phage is a **deterministic-first AI QA engineer** for small-to-medium websites, including apps behind login walls. Paste a target URL (and optionally a specification in Markdown, Gherkin, User Stories, PDF, DOCX, OpenAPI JSON/YAML, CSV/XLSX, or UI mockup images) and Phage:
1. **Explores safely** in headless Chromium (`1366×768`), running passive detectors (`pageerror`, `console.error`, failed requests, same-origin HTTP ≥ 400, asset 404 path-casing hints, broken images, dead internal links, `@axe-core/playwright` accessibility checks, and JS bundle API-key leak detection).
2. **Handles login walls without leaking secrets:** When an auth wall is detected, the orchestrator pauses (`WAITING_USER`) and prompts the user via `ask_user` over SSE. Credentials stay strictly in an in-memory per-run vault (`src/browser/vault.js`) and appear in prompts, logs, events, and Postgres only as `{{cred.<role>.<field>}}` placeholders.
3. **Plans and runs resilient tests:** Combines deterministic parsing, ARIA snapshots, and a `smart`-tier planner with an execution ladder (`exact semantic locator → fuzzy accessible-name match → fast-tier healer → bounded operator escalation`) plus zero-planner `replay` mode.
4. **Triages and reports:** Reruns failed tests twice to catch flakiness, triages confirmed failures (`temperature: 0`), exports self-contained JSON/Markdown/HTML reports, supports human finding labelling (`true_bug`, `false_positive`, `bad_test`, `duplicate`), and exports redacted JSONL datasets from consented runs (`consent_training = true`).

## Measured Engineering Results
From live benchmark evaluations on `https://satvam.vercel.app/` (`docs/OPERATIONS_EVIDENCE.md`):
- **Token cost:** Layered tiering (`fast` + `smart`) + prompt caching reduced tokens per fresh run by **24.3%** (`10,066` → `7,623`), and by **52.8%** across full + replay pairs (`4,747` average tokens, `0` planner calls on replay).
- **Speed:** Wall-clock duration dropped **10.2%** on fresh runs (`125.9 s` → `113.1 s`) and **60.3%** on replay (`50.0 s` average across the pair).
- **Resilience:** Under injected `LLM_FAULT_RATE=0.3` (5 failed/retried LLM calls out of 11, including 429s, 503s, and a 60s upstream timeout), automatic key cooldown + cross-provider fallback (`nvidia` → `groq`) completed the run cleanly with `status: done`.

## Security & Operational Readiness
- **Passcode gate (`ACCESS_PASSCODE`):** HMAC-signed `HttpOnly` session cookie gating UI and `/api/*` (exempting `/healthz`).
- **SSRF guard (`src/security/ssrf.js`):** Rejects non-`http(s)` schemes, localhost, private/link-local/metadata IP ranges, DNS resolutions to private IPs, and unsafe redirect/browser navigation chains.
- **Operate observability:** Prometheus `/metrics`, `/api/ops/summary`, `/api/runs/:id/diagnostics`, `web/ops.html`, queue-depth `429` protection, startup stale-run recovery, and browser crash recovery.
