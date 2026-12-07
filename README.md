# Phage – AI QA Engineer

Paste a URL (and optionally a spec). Phage explores the site in a real browser, asks you for credentials if it needs them, generates test cases, runs them, and flags bugs, while you watch the live agent log.

Built for small-to-medium websites, including ones behind a login.

## Docs (read in this order)
- `AGENTS.md` – rules every coding agent must follow
- `docs/HANDOFF.md` – teammate onboarding & Phase 8+ start guide
- `docs/BASEPLAN.md` – architecture, protocols, metrics, Operate plan
- `docs/CHALLENGE.md` – Infriqa challenge mapping, schedule, submission checklist
- `docs/MASTER_PROMPT.md` – phase-by-phase prompts to paste into Antigravity
- `docs/PROGRESS.md` – the agent updates this after every phase
- `docs/DATA_AND_TRAINING.md` – what is stored and how it can train your own model
- `docs/RESEARCH_LOG.md` – notes for your project report

## Setup
```
cp .env.example .env      # or paste shared .env (never commit)
npm ci
npx playwright install chromium
npm run models:check      # verify model IDs for your keys
npm run llm:ping          # verify one live LLM JSON call
npm run migrate           # apply db/migrations to Neon
npm test                  # offline CI mode: DATABASE_URL=' ' LLM_MOCK=1 npm test
npm start                 # http://localhost:8080
```

## Stack
Node 20 · Express · Playwright · axe-core · NVIDIA / OpenRouter / Groq (OpenAI-compatible) · zod · Neon Postgres · vanilla web UI.
