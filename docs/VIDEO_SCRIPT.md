# Phage – Walkthrough Video Script (Design → Build → Operate)

**Target length:** ~4 minutes · **Resolution:** 1366×768 desktop browser + terminal split

---

## 0:00 – 0:45 · Design (Problem, Architecture, Cost & Safety)
- **Visual:** Open `README.md` and `docs/ARCHITECTURE.md` (`docs/diagrams/system-architecture.png`, `orchestrator-states.png`, `llm-router.png`).
- **Narration:**
  - Small and medium web teams often skip automated QA because manual checks are slow and brittle Playwright scripts break on small UI edits.
  - Pure LLM browser agents solve adaptability, but calling a 120B model on every click is expensive, slow, and risky if passwords leak into prompts.
  - Phage uses a **deterministic-first architecture**: structured specs (Gherkin, Markdown, OpenAPI, CSV/XLSX, PDF, DOCX) parse with zero LLM calls, ARIA snapshots compress pages into compact `eN` refs, and exact/fuzzy semantic locators run before calling a fast-tier healer.
  - Credentials entered in `ask_user` stay strictly in an in-memory vault (`src/browser/vault.js`) — prompts, logs, SSE events, and Postgres rows see only `{{cred.<role>.<field>}}` placeholders.

## 0:45 – 2:15 · Build (Live QA Run, `ask_user`, Replay & Reports)
- **Visual:** Show `web/index.html` (`/`) → submit a run against a target site (with authorization checkbox ticked) → switch to `web/run.html` live SSE console.
- **Narration:**
  - Every run requires explicit ownership/permission confirmation (`authorization_confirmed`), passes an SSRF guard (`src/security/ssrf.js`) that re-checks DNS and redirect chains, and is gated behind `ACCESS_PASSCODE` in production.
  - As the orchestrator transitions `INTAKE → EXPLORE → PLAN → EXECUTE → TRIAGE → REPORT`, events stream in real time over SSE (`/api/runs/:id/events?since=seq`) and persist in Neon Postgres so refreshing restores the full console.
  - If a login wall appears, the run enters `WAITING_USER`, shows the credentials modal, stores secrets in memory only, and continues exploring authenticated pages.
  - Open `web/report.html` to show passive findings (`axe`, console/HTTP errors, masked secret scan), triaged failures, downloadable JSON/MD/HTML reports, and human labelling (`true_bug` / `false_positive` / `bad_test` / `duplicate`).
  - Trigger a **replay run** (`POST /api/runs { replay_of }`) showing `0` planner LLM calls and the healer recovering a perturbed locator.

## 2:15 – 3:30 · Operate (Metrics, Benchmarks, Fault Injection, Infriqa)
- **Visual:** Open `web/ops.html`, `GET /metrics`, `docs/OPERATIONS_EVIDENCE.md`, and `.github/workflows/ci.yml` + `Dockerfile`.
- **Narration:**
  - On `/ops.html` and Prometheus `/metrics`, operators monitor run success rate, p50/p95 durations, token spend by provider/model/key alias (`nvidia#1`, `groq#1`, `openrouter#1`), cache hit rate, 429 cooldown counts, circuit breaker states, and process memory.
  - Show our measured `satvam.vercel.app` benchmark comparison (`npm run eval` + `node src/eval/aggregate.js`): layered tiering + caching reduced tokens per fresh run by **24.3%** (`10,066` → `7,623`) and across replay runs by **52.8%** (`4,747` avg tokens, `-60.3%` wall time).
  - Show the resilience test (`LLM_FAULT_RATE=0.3`): despite 5 injected/upstream faults out of 11 LLM calls, key rotation and cross-provider fallback (`nvidia` → `groq`) finished the run cleanly, and `GET /api/runs/:id/diagnostics?download=1` exported the full diagnostic bundle.
  - Show `Dockerfile` (`mcr.microsoft.com/playwright:v1.65.2-noble`, `/healthz`, `npm run migrate && npm start`) and GitHub Actions CI running offline tests, `npm audit`, and container build, ready for Infriqa Managed hosting.

## 3:30 – 4:00 · Data Loop & Closing
- **Visual:** Show `npm run export:dataset` (`src/export/dataset.js` + `DATASET_CARD.md`) and `docs/CHALLENGE.md`.
- **Narration:**
  - Finally, runs with `consent_training = true` export redacted, site-split JSONL datasets (`trajectories`, `planner`, `triage`, `healer`) for fine-tuning small open models on a T4 GPU, closing the Design → Build → Operate loop.
