# AGENTS.md – Rules for coding agents (Antigravity etc.)

Read `docs/BASEPLAN.md`, `docs/PROGRESS.md`, `docs/CODEBASE_MAP.md`, and `docs/DEBUG_OPTIMIZATION.md` before doing anything.

## Ground rules
1. Work on ONE phase, bug, or open issue at a time (per `docs/MASTER_PROMPT.md`, `docs/DEBUG_OPTIMIZATION.md`, or `docs/HANDOFF.md`). Do not start the next item until verified.
2. Do not change the architecture, folder layout, action protocol, DB schema or JSON shapes in BASEPLAN without asking the user first. Schema changes = a new numbered migration, never edit applied ones.
3. Stack: Node 20+, ES modules, Express, Playwright (+ `@axe-core/playwright`), `openai` SDK (used against NVIDIA / OpenRouter / Groq base URLs), `zod`, `pg` (Neon), `dotenv`, `vitest`. Frontend: vanilla HTML/CSS/JS, no build step.
4. Never execute LLM-generated code. LLM output is JSON only, validated by zod, then run by our interpreters.
5. Secrets: never hardcode, never log, never send to an LLM. API keys come from env via `src/config.js`. User credentials live only in `src/browser/vault.js` (memory) and appear in prompts/logs/DB only as `{{cred.<role>.<field>}}` placeholders. Everything written to logs, events or the DB goes through `redact()`.
6. All LLM calls go through `src/llm/router.js`. No direct SDK calls elsewhere. Every call is recorded in `llm_calls`.
7. Every meaningful step emits an event through `src/orchestrator/events.js` (streamed to the UI and stored in `agent_events`).
8. Prefer deterministic code over LLM calls. Add an LLM call only where BASEPLAN says the role needs one.
9. Do NOT add a demo/sample app to the product. Tests may use tiny HTML fixtures in `tests/fixtures`, served by the test itself.
10. UI: use only the tokens in `web/styles/tokens.css` (pale yellow 60%, black 30%, white 10%). No other colours. Status is conveyed by icon shape + text, not colour alone.
11. Safety guards (authorization checkbox, origin allowlist, destructive-action confirm, rate limits) are mandatory and must not be bypassed or made optional.
12. Every phase ends with: (a) acceptance checks passing, (b) a short entry appended to `docs/PROGRESS.md` (what was done, how to run, new dependencies, known gaps). No new dependencies without listing them there.
13. The project must be runnable after every phase (`npm test` green, server starts).
14. Keep modules small and single-purpose. If something is ambiguous, ask the user instead of guessing.
15. Do not invent model names or provider limits. Read them from `config/llm.json`; verify with `npm run models:check`.

## Git workflow
- One branch per phase or issue from up-to-date `origin/main`: `phase-<N>-<short-name>`, `fix/<short-name>`, or `feat/<short-name>`. Run `git fetch origin` before branching so consecutive issue branches never stack unmerged work.
- Micro-commits: one logical change per commit (a module, a test file, a doc update). If a commit touches unrelated things or exceeds roughly 150 changed lines, split it.
- Commit as soon as a unit works and its tests pass. Never commit a red `npm test`.
- Message format (Conventional Commits): `type(scope): summary` with types `feat`, `fix`, `test`, `docs`, `chore`, `refactor`, `ci`. Example: `feat(llm): add key pool with 429 cooldown`. Body optional, one or two lines on why.
- Push after every commit, or at least every 3 commits. If a push fails, stop and tell the user.
- Before every commit run `git status` and `git diff --staged`; make sure no secrets, `.env`, `data/`, `reports/`, `node_modules` or API keys are staged. The repo will be public.
- End of phase/issue: update `docs/PROGRESS.md` (done / how to run / new dependencies / known gaps), commit it, and push the branch. If the user asks for a PR, open it (or provide `https://github.com/JanardhanS56/phage/pull/new/<branch>` when `gh` CLI is unavailable) and leave `main` clean; otherwise merge into `main` with `--no-ff` (tag `phase-<N>-done` for phases) and push `main`.
- Never force-push, rewrite history, or delete branches/tags without asking the user.
- If you break something, fix it with a new commit (`fix(...)` or `revert`), do not hide it.
