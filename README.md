# Phage – AI QA Engineer

Paste a URL (and optionally a specification). Phage explores the site in a real headless Chromium browser, prompts you for credentials only when needed (keeping them in memory only), generates and executes semantic test suites, heals broken locators, triages failures, and streams live progress to the UI.

Built for small-to-medium websites, including apps behind login walls.

![Phage New Run UI](docs/screenshots/new-run.png)

---

## Key Capabilities
- **Multi-format Spec Ingestion:** Paste text or upload `.md`, `.txt`, `.feature` (Gherkin), user stories, `.pdf`, `.docx`, OpenAPI `.json`/`.yaml`/`.yml`, `.csv`/`.xlsx` test sheets, or mockup images (`.png`/`.jpg`/`.webp`/`.gif` via `vision_judge`). Omit specs to run in `exploratory_nospec` mode.
- **Deterministic-First Exploration & Passive Detectors:** Same-origin BFS crawl capturing ARIA snapshots, detecting login/signup walls, and scanning for `pageerror`, `console.error`, failed network requests, HTTP ≥ 400s, asset 404s, broken images, dead links, `@axe-core/playwright` accessibility issues, and masked JS bundle secret leaks.
- **Zero-Secret-Leakage Architecture:** Passwords entered via `ask_user` stay in an in-memory vault (`src/browser/vault.js`); prompts, logs, SSE events, and Postgres rows see only `{{cred.<role>.<field>}}` placeholders after `redact()`.
- **Layered LLM Router & Key Pool:** Supports NVIDIA NIM, OpenRouter, and Groq via OpenAI-compatible SDK with round-robin key rotation, `Retry-After` 429 cooldowns, `sha256` Postgres prompt caching, Zod schema validation + repair retry, `fast` → `smart` escalation, and provider circuit breakers.
- **Execution Ladder & Zero-Planner Replay:** `exact locator → fuzzy accessible-name match → fast-tier healer → bounded operator escalation`, plus `POST /api/runs { replay_of }` with `0` planner LLM calls.
- **Triage, Reports & Operate:** 2× flaky reruns, `temperature: 0` failure triage, downloadable JSON/Markdown/HTML reports with human labelling (`true_bug`, `false_positive`, `bad_test`, `duplicate`), Prometheus `/metrics`, `/api/ops/summary`, `/api/runs/:id/diagnostics`, and `web/ops.html`.
- **Consented Dataset Export:** `npm run export:dataset` exports `trajectories`, `planner`, `triage`, and `healer` JSONL splits (`train/` & `val/` by site host) + `DATASET_CARD.md` strictly from `consent_training = true` runs with second-pass PII/secret scrubbing.

---
[![Architecture diagram of janardhans56/phage](https://gitdiagram.com/janardhans56/phage/diagram.png)](https://gitdiagram.com/janardhans56/phage?utm_source=readme&utm_medium=picture)
---

## Screenshots

| Live Agent Console (`/run.html`) | Findings & Triage Report (`/report.html`) |
|---|---|
| ![Live Agent Console](docs/screenshots/live-run.png) | ![Findings Report](docs/screenshots/report.png) |

| Ops & Reliability Dashboard (`/ops.html`) | System Architecture |
|---|---|
| ![Ops Dashboard](docs/screenshots/ops.png) | ![System Architecture](docs/diagrams/system-architecture.png) |

---

## Quickstart (Fresh Clone)

### Prerequisites
- Node.js `>= 20`
- Chromium dependencies (installed via Playwright)
- A Postgres database URL (e.g. Neon Postgres) and at least one provider API key (`NVIDIA_API_KEYS`, `OPENROUTER_API_KEYS`, or `GROQ_API_KEYS`) for live runs — **or** use offline mock mode (`LLM_MOCK=1`).

### 1. Install & Verify Offline (No DB or API Keys Needed)
```bash
git clone https://github.com/dkayush7373/phage.git
cd phage
npm ci
npx playwright install chromium
```

Run the full offline CI test suite:
- **Windows PowerShell 5.1:**
  ```powershell
  $env:DATABASE_URL=' '; $env:LLM_MOCK='1'; npm test
  ```
- **bash / zsh:**
  ```bash
  DATABASE_URL=' ' LLM_MOCK=1 npm test
  ```

### 2. Configure & Run Live
```bash
cp .env.example .env
# Edit .env: set DATABASE_URL (Neon Postgres), APP_SECRET, ACCESS_PASSCODE, and provider API keys
npm run migrate            # apply SQL migrations to Postgres
npm run models:check       # verify configured model IDs in config/llm.json
npm run llm:ping           # verify one live structured JSON call
npm start                  # starts server on http://localhost:8080
```

### 3. CLI Utilities
- **Run benchmark evaluation:** `npm run eval -- --bench satvam --repeat 1 --experiment optimised`
- **Compare aggregated benchmark runs:** `node src/eval/aggregate.js`
- **Export consented training JSONL datasets:** `npm run export:dataset -- --out data/export`

---

## Architecture & Docs
- [docs/OVERVIEW.md](docs/OVERVIEW.md) — Problem, solution, and measured results
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Mermaid diagrams + exported PNG/SVG in [docs/diagrams/](docs/diagrams/)
- [docs/OPERATIONS_EVIDENCE.md](docs/OPERATIONS_EVIDENCE.md) — Baseline vs optimised benchmarks, fault-injection run (`LLM_FAULT_RATE=0.3`), incidents, and security checklist
- [docs/DATA_AND_TRAINING.md](docs/DATA_AND_TRAINING.md) — Dataset schema, consent model, and Kaggle T4 QLoRA notes
- [docs/DEPLOY.md](docs/DEPLOY.md) — Docker build, security variables, and Infriqa deployment status
- [docs/CHALLENGE.md](docs/CHALLENGE.md) — Design / Build / Operate challenge checklist
- [docs/VIDEO_SCRIPT.md](docs/VIDEO_SCRIPT.md) — Walkthrough video script

---

## Limitations
- **CAPTCHAs & Anti-Bot Gates:** Phage never attempts to bypass CAPTCHAs, Cloudflare Turnstile, or WAF bot challenges. When detected, it emits a `bot_blocked` warning/finding and stops rather than circumventing protections.
- **Canvas / WebGL-Heavy Applications:** Phage relies on the browser accessibility tree (ARIA snapshots) and semantic locators (`role`, `label`, `placeholder`, `text`). Pure `<canvas>`/WebGL games or diagram editors without accessible DOM controls cannot be reliably inspected or driven.
- **Free-Tier LLM Rate Limits:** Under heavy concurrency across multiple providers, free-tier RPM/TPM limits can temporarily cool down all keys. Phage emits a `RATE_LIMITED` waiting status to the UI and respects `Retry-After` cooldowns, which increases run latency when free keys saturate.
- **Local Network / DNS Policies:** Live Postgres (`DATABASE_URL`) and provider endpoints require outbound TLS/DNS access from the host environment; environments blocking `.neon.tech` DNS cannot run live DB migrations or dataset exports until DNS access is available.

---

## Stack & License
Node.js 20+ (ES modules) · Express 5 · Playwright + `@axe-core/playwright` · OpenAI SDK (`NVIDIA` / `OpenRouter` / `Groq`) · Zod · Postgres (`pg`) · `pdfjs-dist` · `mammoth` · `js-yaml` · `read-excel-file` · Vitest · Vanilla HTML/CSS/JS.

Licensed under the [MIT License](LICENSE).
