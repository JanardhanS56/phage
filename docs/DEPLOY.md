# Deploying Phage (Phase 3 Skeleton)

## 1. Container build
- Base image: `mcr.microsoft.com/playwright:v1.65.2-noble` (matches `playwright` `1.65.2` in `package.json`).
- Startup command: `npm run migrate && npm start` (applies pending SQL migrations in `db/migrations/` before starting Express on `PORT`, default `8080`).
- Healthcheck: `GET /healthz` returns `200 { ok: true, service: "phage", ... }` (exempt from the passcode gate).
- `.dockerignore` excludes `.env`, `node_modules`, `data/`, `reports/`, `tests/`, and `docs/`.

Local / manual build & run:
```sh
docker build -t phage:latest .
docker run --rm --ipc=host -p 8080:8080 --env-file .env phage:latest
```
> `--ipc=host` (or `--shm-size=1gb`) is recommended for Chromium inside containers to avoid `/dev/shm` crashes.

## 2. Required & security environment variables
| Variable | Purpose | Production setting |
|---|---|---|
| `DATABASE_URL` | Neon Postgres connection string | Required |
| `ACCESS_PASSCODE` | Passcode gating UI & `/api/*` (exempts `/healthz`) | Set a strong passcode |
| `APP_SECRET` | HMAC key for signing `phage_session` cookies | Long random string |
| `RATE_LIMIT_RUNS_PER_HOUR` | Per-IP cap on `POST /api/runs` | e.g. `10` |
| `ALLOW_PRIVATE_TARGETS` | Allow loopback/private IPs (SSRF guard) | `0` in production |
| `MAX_CONCURRENT_RUNS` | Parallel Chromium runs | `1` on small containers |
| `ARTIFACTS_DIR` | Screenshot/artifact storage directory | Volume mount path (e.g. `/app/data/artifacts`) |
| `NVIDIA_API_KEYS` / `OPENROUTER_API_KEYS` / `GROQ_API_KEYS` | Comma-separated provider keys | Set at least one |

## 3. Security hardening active in Phase 3
1. **Passcode gate** ([src/security/passcode.js](../src/security/passcode.js)): When `ACCESS_PASSCODE` is set, unauthenticated browser visits redirect `302` to `/login.html` and unauthenticated `/api/*` calls receive `401`. Login sets an `HttpOnly`, `SameSite=Lax`, HMAC-SHA256 signed `phage_session` cookie (with `Secure` when behind TLS/proxy).
2. **Per-IP rate limiting** ([src/security/ratelimit.js](../src/security/ratelimit.js)): Limits `POST /api/runs` to `RATE_LIMIT_RUNS_PER_HOUR` per IP (`429` + `Retry-After`) and `POST /api/auth/login` to 20 attempts per 15 min per IP.
3. **SSRF guard** ([src/security/ssrf.js](../src/security/ssrf.js)): Rejects non-`http(s)` schemes, `localhost`, `.local`/`.internal`, loopback/private/CGNAT/link-local/metadata IPv4 & IPv6 ranges (including IPv4-mapped IPv6), DNS resolutions to blocked IPs, and redirect chains / Chromium navigation requests to blocked targets unless `ALLOW_PRIVATE_TARGETS=1`.

## 4. Infriqa deployment status & open instructions needed
- **Status**: Container image (`Dockerfile`), `.dockerignore`, healthcheck, and security gates are implemented and verified in tests and CI (`docker build -t phage:ci .`). Live Infriqa deployment is **deferred** until core agent phases (Phases 4–11) are built, because Infriqa Studio is currently in beta (remote coding task failed internally with `litellm.BadRequestError` on `model=infriqa-strong`, though `Readiness` + `Ship Console` -> `Create app for this repo` from `main` is available).
- **Verified locally behind `ACCESS_PASSCODE`**:
  - `GET /healthz` -> `200`
  - Unauthenticated `GET /api/runs` -> `401`
  - SSRF `POST /api/runs` to `http://169.254.169.254/latest/meta-data/` -> `400`
  - `/login.html` unlock + placeholder Chromium run on `https://example.com` -> `done` (`rssMb: 130`, `heapUsedMb: 61`).
- **Remaining before final submission**:
  - Deploy `main` via Infriqa Managed (`Create app for this repo`) or fallback container host and verify the live HTTPS URL, `/healthz`, passcode gate, volume persistence (`ARTIFACTS_DIR`), and SSE idle timeout.
