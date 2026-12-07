# AGENTS.md – Rules for coding agents (Antigravity etc.)

Read `docs/BASEPLAN.md` and `docs/PROGRESS.md` before doing anything.

## Ground rules
1. Work on ONE phase at a time, exactly as defined in `docs/MASTER_PROMPT.md`. Do not start the next phase.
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
