# PROGRESS

Agent: append one entry per completed phase.

## Phase N – <name> (date)
- Done:
- How to run:
- New dependencies:
- Known gaps:

---

## Open items (ask the user, do not guess)
- Infriqa deployment requirements: build method (Dockerfile or buildpack), memory/CPU limits, persistent volumes, env var handling, request timeout for long-lived SSE connections.
- Unstop challenge rules/deadline/evaluation criteria (not readable from the share link).
- Which LLM provider keys are available, and the verified model IDs (`npm run models:check`).
- Which real sites will be used as benchmarks and whether bugs can be planted in them.
- Infriqa Phase 2 Deploy/Operate instructions (paste when published).
- Confirm Unstop registration (deadline was 5 Dec) and Infriqa account.

## Phase 0 – Setup (2026-12-07)
- Done: Installed dependencies and Playwright Chromium; implemented `src/config.js` (`.env` loading, comma-separated key parsing, zod-validated defaults, safe non-secret summary), `src/logger.js` (structured JSON logs, redaction hook, `runId`/child support), `src/server/index.js` (Express + Helmet, `GET /healthz`, static `web/`, graceful shutdown), exported `"not implemented"` stubs across remaining modules, and unit tests in `tests/config.test.js`.
- How to run: `npm test` (5 tests passing) and `npm start` (serves `GET /healthz` on port 8080 by default).
- New dependencies: `express` (`^5.3.0`), `helmet` (`^8.3.0`), `playwright` (`^1.65.2`), `@axe-core/playwright` (`^4.14.1`), `openai` (`^7.71.0`), `zod` (`^4.6.7`), `pg` (`^8.23.1`), `dotenv` (`^18.0.10`), `multer` (`^2.5.0`); dev: `vitest` (`^5.1.2`).
- Known gaps: `Dockerfile` still references Playwright `v1.49.0-jammy` while `package.json` installed `playwright@^1.65.2` (to align in Phase 3); `web/` HTML/CSS pages and Phase 1+ modules are stubs.

## Phase 1 – Database (2026-12-07)
- Done: Linked Neon Postgres (`red-darkness-51175880`, branch `production`) into `.env`; implemented `src/db/pool.js` (`pg` Pool with Neon SSL handling and missing `DATABASE_URL` guard), `src/db/migrate.js` (ordered SQL migrations tracked in `schema_migrations`), `src/db/redact.js` (redacts vault values, API keys, auth headers, DB credentials, and password-like fields while preserving `{{cred.*}}` placeholders), `src/db/repo.js` (table repository helpers calling `redact()` on all writes), plus unit tests in `tests/redact.test.js` and `tests/db.test.js`. Verified `npm run migrate` created all 13 tables on Neon.
- How to run: Set `DATABASE_URL` in `.env`, run `npm run migrate`, and run `npm test` (15 tests passing).
- New dependencies: None (uses existing `pg` and `vitest`).
- Known gaps: Integration tests in `tests/db.test.js` use a mocked `pg` pool (`TEST_DATABASE_URL` not configured for isolated CI DB runs yet); `src/logger.js` still uses its built-in `defaultRedact` until wired with vault in Phase 2/5.
