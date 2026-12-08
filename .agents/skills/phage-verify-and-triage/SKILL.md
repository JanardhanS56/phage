---
name: phage-verify-and-triage
description: >-
  Use when verifying Phage fixes offline on Windows PowerShell 5.1, running
  non-polluting live LLM/crawler checks against target URLs, smoke-testing
  Infriqa deployments, or triaging Infriqa AI App Intelligence security findings.
---

# Phage Verification & Infriqa Triage Runbook

## 1. Windows PowerShell 5.1 Test & Script Patterns
- Chain commands with `;` (never `&&` or `||`).
- Run offline CI suite:
  `$env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test`
- Run inline ESM Node scripts via single-quoted here-string stdin (avoids quote escaping failures):
  ```powershell
  @'
  // ESM code
  '@ | node --input-type=module -
  ```

## 2. Non-Polluting Live Verification (`LLM_MOCK=0`)
- Keep `$env:DATABASE_URL=' '` so live smoke runs do not write test rows into Neon Postgres.
- Pass `skipCache: true` to `complete()`, `generatePlan()`, or `parseImageMockup()` so cached responses do not mask live provider behavior; pass `persistFindings: false` to `crawlSite()`.
- Never read or print `.env` or raw API keys.

## 3. Infriqa Deployment Smoke Checks
- Verify: `GET /healthz` (`200`), `GET /api/auth/status` (`enabled: true` when `ACCESS_PASSCODE` is set), `GET /api/system/status` (`hasKeys: true`), `GET /metrics`, `GET /api/runs/:id/report?format=json`, and >=65s SSE persistence on `/api/runs/:id/events`.
- Note: Container restarts clear `/app/data/artifacts` unless mounted to a persistent volume (`404` on `/api/artifacts/:id`), while `/api/runs/:id/report` dynamically rebuilds from Postgres.

## 4. Triaging Infriqa AI App Intelligence Reports
- Check `git ls-files .env .env.local`, `.gitignore`, `.dockerignore`, `src/config.js`, `src/db/pool.js`, and `src/db/redact.js` before accepting `Plaintext Secret Inferred` findings (`DATABASE_URL` / `PGPASSWORD` are typically env-var name heuristics when stored in encrypted Secrets).
- Prioritize verifying real controls: `ACCESS_PASSCODE` + `APP_SECRET` enabled, `ALLOW_PRIVATE_TARGETS=0`, and `sslmode=require`/`verify-full` or VPC isolation on Postgres port `5432`.
