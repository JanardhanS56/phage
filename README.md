# Phage — Autonomous AI QA Engineer

[![Node.js](https://img.shields.io/badge/Node.js-20%2B%20ESM-111111?style=flat-square)](package.json)
[![Tests](https://img.shields.io/badge/Vitest%20%2B%20Playwright-25%20files%20%7C%20103%20passing-111111?style=flat-square)](tests/)
[![License](https://img.shields.io/badge/License-MIT-111111?style=flat-square)](LICENSE)
[![Live Demo](https://img.shields.io/badge/Infriqa%20Managed-phage--dev.infriqa.ai-111111?style=flat-square)](https://phage-dev.infriqa.ai)

**Phage** is a deterministic-first AI QA engineer for small-to-medium web applications — including authenticated apps behind login walls. Paste a target URL (and optionally attach a spec in Markdown, Gherkin, PDF, DOCX, OpenAPI, spreadsheets, or UI mockups); Phage explores the site in real headless Chromium, generates and executes semantic test suites, self-heals broken locators, isolates flaky tests, detects passive runtime/accessibility/security bugs, and streams live progress to an observable web console.

> **Live Deployment:** [https://phage-dev.infriqa.ai](https://phage-dev.infriqa.ai) · **Repository:** [JanardhanS56/phage](https://github.com/JanardhanS56/phage)

![Phage New Run UI](docs/screenshots/new-run.png)

---

## Why Phage?

Pure LLM browser agents are expensive, slow, and dangerous when credentials appear in prompts; hand-written Playwright scripts shatter on small UI edits. Phage enforces three architectural boundaries:

1. **Deterministic First, LLM Second:** Structured specs parse without LLM calls; exploration uses a same-origin BFS crawler with compact ARIA snapshots (`eN` refs); test execution follows `exact semantic locator → fuzzy accessible-name match → fast-tier healer → bounded operator`; and **Replay mode** re-runs saved suites with **`0` planner LLM calls**.
2. **Zero-Secret-Leakage Vault:** Credentials entered in `ask_user` prompts stay strictly in an in-memory per-run vault ([`src/browser/vault.js`](src/browser/vault.js)). Prompts, logs, SSE streams, and Postgres rows receive only `{{cred.<role>.<field>}}` placeholders via [`redact()`](src/db/redact.js).
3. **Production & Operate Hardening:** Protected by an HMAC-signed `ACCESS_PASSCODE` cookie gate, per-IP rate limits, DNS-rechecking SSRF protection, queue backpressure (`429`), multi-provider key pools + circuit breakers, Prometheus `/metrics`, and per-run diagnostics bundles.

---

## Measured Benchmarks & Resilience

Measured live against Neon Postgres (`npm run eval` + `node src/eval/aggregate.js`; full evidence in [`docs/OPERATIONS_EVIDENCE.md`](docs/OPERATIONS_EVIDENCE.md)):

| Experiment | Benchmark | Valid Test % | Precision | Tokens / Run | Cache Hit % | Wall Time |
|---|---|---:|---:|---:|---:|---:|
| `baseline` (all `smart`, no cache) | `satvam.vercel.app` | 75% | 86% | 10,066 | 0% | 125.9 s |
| `optimised` (layered tiers + cache) | `satvam.vercel.app` | 75% | 86% | **7,623 (-24.3%)** | **20%** | **113.1 s (-10.2%)** |
| `replay-opt` (avg w/ replay) | `satvam.vercel.app` | 75% | 43% | **4,747 (-52.8%)** | **38%** | **50.0 s (-60.3%)** |
| `optimised` (`exploratory_nospec`) | `train-resque.vercel.app` | **100%** | **93%** | 17,691 | 0% | 235.2 s |

- **Fault-Injection Resilience (`LLM_FAULT_RATE=0.3`):** On a live run against `satvam.vercel.app` (`5f18f154`), `5/11` LLM calls failed with injected `429`/`503` errors and an upstream `60s` timeout — Phage rotated keys, failed over across NVIDIA → Groq, and still finished cleanly as `done`.
- **Real Bugs Caught:** Exposed Groq API keys and Supabase service JWTs (masked via JS bundle secret scan), HTTP `503`/`404` responses, dead DNS endpoints, and serious `@axe-core/playwright` contrast/ARIA violations.

---

## Key Capabilities

- **Multi-Format Spec Ingestion:** `.md`, `.txt`, `.feature` (Gherkin), user stories, `.pdf`, `.docx`, OpenAPI `.json`/`.yaml`/`.yml`, `.csv`/`.xlsx`, and UI mockup screenshots (`.png`/`.jpg`/`.webp`/`.gif` via `vision_judge`), or `exploratory_nospec` mode when omitted.
- **Explorer & Passive Detectors:** Same-origin BFS crawl + SPA hydration settle + login-wall detection (`ask_user` credentials modal) + passive checks for `pageerror`, `console.error`, failed requests, HTTP `>= 400`, asset `404`s (with path-casing hints), broken images, dead links, `@axe-core/playwright` violations, and masked JS secret leaks.
- **Multi-Provider LLM Router:** OpenAI-compatible routing across **NVIDIA NIM**, **OpenRouter**, and **Groq** with per-key RPM token buckets, `Retry-After` 429 cooldowns, `sha256` Postgres prompt cache, Zod validation + repair retry, `fast` → `smart` escalation, and circuit breakers.
- **Triage, Reports & Ground-Truth Labelling:** Up to 2× flaky reruns, `temperature: 0` failure classification (`app_bug`, `bad_test`, `env_issue`), separated **Website Bugs**, **Accessibility Issues**, and collapsed **Test & Agent Diagnostics**, downloadable `JSON`/`MD`/`HTML` reports, and 1-click verdict pills (`PATCH /api/findings/:id`).
- **Consented Training Data Export:** `npm run export:dataset` exports `trajectories`, `planner`, `triage`, and `healer` JSONL splits (`train/` & `val/` grouped by site host) + `DATASET_CARD.md` strictly from `consent_training = true` runs with second-pass PII scrubbing.

---

## Architecture & UI

| Live Agent Console (`/run.html`) | Findings & Triage Report (`/report.html`) |
|---|---|
| ![Live Agent Console](docs/screenshots/live-run.png) | ![Findings Report](docs/screenshots/report.png) |

| Ops & Reliability Dashboard (`/ops.html`) | System Architecture |
|---|---|
| ![Ops Dashboard](docs/screenshots/ops.png) | ![System Architecture](docs/diagrams/system-architecture.png) |

Additional exported diagrams (`SVG` & `PNG`) live in [`docs/diagrams/`](docs/diagrams/) and [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) (state machine, LLM router/key pool, 13-table data model, and deployment topology).

---

## Quickstart

### Prerequisites
- **Node.js `>= 20`** (tested on `20+` / `24`) and **Playwright Chromium**
- **Postgres** (`DATABASE_URL` or `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`/`PGPASSWORD`) + at least one LLM provider key (`NVIDIA_API_KEYS`, `OPENROUTER_API_KEYS`, or `GROQ_API_KEYS`) for live runs — or run fully offline with `LLM_MOCK=1`.

### 1. Clone & Verify Offline (`25` Test Files, `103` Tests)
```bash
git clone https://github.com/JanardhanS56/phage.git
cd phage
npm ci
npx playwright install chromium
```

Run the full offline test suite (unit, security, integration, Playwright E2E, mobile/desktop responsive + `@axe-core/playwright`):
- **Windows PowerShell 5.1:**
  ```powershell
  $env:DATABASE_URL=' '; $env:PGHOST=' '; $env:LLM_MOCK='1'; npm test
  ```
- **bash / zsh:**
  ```bash
  DATABASE_URL=' ' PGHOST=' ' LLM_MOCK=1 npm test
  ```

### 2. Run Locally Against Live Sites & Postgres
```bash
cp .env.example .env
# Set DATABASE_URL (e.g. Neon Postgres), APP_SECRET, ACCESS_PASSCODE, and provider API keys
npm run migrate            # apply SQL migrations in db/migrations/
npm run models:check       # verify configured model IDs in config/llm.json
npm run llm:ping           # verify a live structured JSON call
npm start                  # starts Express server on http://localhost:8080
```

### 3. Docker Container
```bash
docker build -t phage:latest .
docker run --rm --ipc=host -p 8080:8080 --env-file .env phage:latest
```
The container uses `mcr.microsoft.com/playwright:v1.65.2-noble`, executes `npm run migrate && npm start`, binds `0.0.0.0:$PORT` (`8080`), and exposes unauthenticated `GET /healthz` and `GET /api/health` checks.

---

## Project Structure

```text
phage/
├── config/llm.json            # Provider base URLs, tier candidates, timeouts, role map
├── db/migrations/             # Additive SQL migrations (13 tables + indexes)
├── prompts/ & skills/         # Versioned role prompts and context-selected QA skills
├── src/
│   ├── browser/               # Playwright contexts, ARIA snapshots, Action interpreter, vault, detectors
│   ├── db/                    # Pool (Neon SSL + PG* fallback), migrations, redact(), repo queries
│   ├── explorer/              # Same-origin BFS crawl, login-wall detection, auth, site map
│   ├── executor/              # Exact/fuzzy locator, fast healer, smart operator, test runner
│   ├── llm/                   # Router, multi-key RPM pool, sha256 cache, budgets, JSON repair
│   ├── orchestrator/          # State machine, SSE event emitter, ask_user bridge, error taxonomy
│   ├── planner/               # Zod TestSuite schema, <title> sanitizer, dedupe & cap
│   ├── ops/, eval/, export/   # Prometheus /metrics, diagnostics, benchmark harness, JSONL export
│   ├── security/              # ACCESS_PASSCODE gate, per-IP rate limits, SSRF guard
│   ├── server/                # Express 5 app, REST routes, SSE stream, FIFO run queue
│   ├── spec/                  # Deterministic + vision parsers (.md/.feature/.pdf/.docx/openapi/xlsx/img)
│   └── triage/ & report/      # Flaky reruns, finding dedupe, JSON/MD/HTML report builders
├── web/                       # Vanilla HTML/CSS/JS UI (tokens.css 60/30/10 palette, zero build step)
├── tests/                     # 25 Vitest + Playwright + Axe suites (103 tests)
└── docs/                      # Architecture, operations evidence, deploy guide, challenge notes
```

---

## CLI Utilities & Key Endpoints

- **Benchmark Evaluation:** `npm run eval -- --bench satvam --repeat 1 --experiment optimised`
- **Aggregate Results:** `node src/eval/aggregate.js`
- **Dataset Export:** `npm run export:dataset -- --out data/export`
- **Operational Endpoints:** `GET /healthz`, `GET /api/health`, `GET /api/system/status`, `GET /api/ops/summary`, `GET /metrics`, `GET /api/runs/:id/diagnostics?download=1`

---

## Documentation
- [docs/OVERVIEW.md](docs/OVERVIEW.md) — Problem statement, architecture summary, and results
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — System, state-machine, LLM router, and DB diagrams
- [docs/OPERATIONS_EVIDENCE.md](docs/OPERATIONS_EVIDENCE.md) — Benchmark metrics, fault-injection proof, and Infriqa smoke checks
- [docs/DEPLOY.md](docs/DEPLOY.md) — Container build, required secrets, and security hardening
- [docs/DATA_AND_TRAINING.md](docs/DATA_AND_TRAINING.md) — Consented dataset schema and fine-tuning pipeline
- [docs/CHALLENGE.md](docs/CHALLENGE.md) — Design / Build / Operate challenge checklist

---

## Limitations
- **CAPTCHAs & Anti-Bot Gates:** Phage never attempts to bypass CAPTCHAs, Cloudflare Turnstile, or WAF challenges; when detected, it logs `bot_blocked` and stops cleanly.
- **Canvas / WebGL-Only Apps:** Phage drives pages via accessibility trees and semantic DOM locators; pure `<canvas>`/WebGL surfaces without accessible controls cannot be tested reliably.
- **Free-Tier LLM Rate Limits:** Simultaneous runs on free-tier keys can hit RPM/TPM limits; Phage emits `RATE_LIMITED` status and waits safely for `Retry-After` cooldowns.

---

## Tech Stack & License
Node.js 20+ (ES modules) · Express 5 · Playwright + `@axe-core/playwright` · OpenAI SDK (`NVIDIA` / `OpenRouter` / `Groq`) · Zod · Postgres (`pg`) · Helmet · Multer · `pdfjs-dist` · `mammoth` · `js-yaml` · `read-excel-file` · Vitest · Vanilla HTML/CSS/JS.

Licensed under the [MIT License](LICENSE).
