# Production ops

Operator runbook for the CCC API if hosted on Railway. CCC currently runs locally; Railway is not connected. Full env catalog and defaults: [`.env.example`](../../.env.example). API contracts: [`docs/api/API.md`](../api/API.md). This file is the rotation, health-check, and deploy/rollback procedure.

## Runtime

- Node 22 LTS. Nixpacks reads `engines.node` in `package.json` before `.nvmrc`, and `>=22.0.0` resolves to the newest major it ships. Set `NIXPACKS_NODE_VERSION=22` on both Railway services to get the version CI tests.
- No Dockerfile. Railway builds with Nixpacks (`railway.toml`).

## Probes

| Route | Role | Railway |
|-------|------|---------|
| `GET /api/hello` | Liveness: Node process is up. No auth, master CV, or Redis. | Do **not** use as `healthcheckPath`. |
| `GET /api/ready` | Readiness: `auth`, `masterCv`, `redis` env/config. 200 or 503 `not_ready`. No LLM, no Redis ping, no secrets in the body. | `railway.toml` `healthcheckPath` / timeout 300s. |

A 200 on hello with 503 on ready means the process is up but cannot serve tailor: missing master CV or Redis env, or auth still 503 because instrumentation did not run. A missing `TAILOR_API_KEY` in a production-like deploy usually never reaches this state — startup exits first.

## Required production env

Catalog with defaults: `.env.example`. Do not copy that file into Railway as-is (`LANGFUSE_TRACING=false` is a safe default; empty provider keys are not).

| Var | If missing |
|-----|------------|
| `TAILOR_API_KEY` | **Startup fatal** in production-like deploys (`NODE_ENV=production` or `RAILWAY_ENVIRONMENT` / `VERCEL_ENV=production`). The new deployment exits at startup, and any previous deployment keeps serving. Per-request 503 remains if instrumentation did not run. |
| `MASTER_CV_JSON` or `MASTER_CV_PATH` | Process can start; `GET /api/ready` `masterCv` fails (503). |
| `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` | Process can start; `GET /api/ready` `redis` fails (503). |
| At least one provider key matching `TAILOR_MODEL` | Ready may be 200; tailor LLM calls fail at request time. |

Optional: Langfuse / LangSmith (`LANGFUSE_TRACING` / `LANGSMITH_TRACING` must be exactly `true` to enable). Inbox cron also needs Gmail + `INBOX_SCAN_ENABLED=1` on that service.

Never set `TAILOR_AUTH_INSECURE_BYPASS` on Railway. Startup is fatal if it is set with a production marker.

## Rotate `TAILOR_API_KEY` (R21a)

Old Bearer tokens fail only once a deployment with the new value is active and the previous one is gone. There is no dual-key overlap.

1. Generate a high-entropy secret: `openssl rand -base64 32`.
2. Set it as `TAILOR_API_KEY` on the **Railway web service** and in every Bearer presenter (smoke CLI, ccc-frontend BFF). Do not put the value on a command line, in a ticket, or in a screenshot.
   - Smoke (`npm run smoke`) reads `TAILOR_API_KEY` from the process environment. Its dotenv load is repo-root **`.env` only** — it does **not** load `.env.local` (Next.js `npm run dev` does). Put the rotated key in `.env` by editing that file (do not `cp .env.local .env` over an existing `.env`). If the new value already lives in `.env.local`, copy only the `TAILOR_API_KEY` line into `.env`.
   - Railway deployment Details can show unmasked custom variables — treat dashboard access as secret access.
3. Deploy the staged variable change and wait for the new deployment to become active. A **Restart** keeps the old value. If the new deployment exits or fails `/api/ready`, the previous one keeps serving with the old key. To cut off a leaked key at once, remove the active deployment first; the API is down until the new one is active.
4. Verify the old and new keys separately. With the old Bearer, `POST /api/tailor-cv` must return **401**. If it is still accepted, the old deployment is live: remove it, then fix the new one. A **429** does not confirm revocation: stop clients still using the old key, wait for `Retry-After`, and retry. With the new Bearer, smoke should return **200** (`npm run smoke -- <prod-url>`).
5. If the leak was in git or logs, assume the old value is burned; rotate again if it was committed.

**When to rotate:** rotate on suspected exposure, such as a secret appearing in a screenshot, ticket or command line. Under shipped `RATE_LIMIT_MAX=5` / `RATE_LIMIT_SECRET_MAX=2`, one busy caller can exhaust the secret bucket. Even with a higher shared cap, several legitimate callers can exhaust it together. Check expected traffic and BFF concurrency before treating 429s as evidence of exposure. If legitimate traffic does not explain repeated shared-bucket denials, rotate the key before raising the cap.

## Rate-limit defaults (owner)

Shipped defaults: `RATE_LIMIT_MAX=5` (per caller: `session:<id>` or IP) and `RATE_LIMIT_SECRET_MAX=2` (global hashed-secret cap). With 5 / 2 the global window wins first, so two BFF users cannot each get 5. Raising the secret cap is an **operator env change**, not a code default change. Typical BFF formula: `>= concurrent users × RATE_LIMIT_MAX`.

## Railway deploy

Web service (`railway.toml`):

- Builder: Nixpacks. `buildCommand` `npm run build`. `startCommand` `npm start`.
- Healthcheck: `/api/ready`, timeout 300, restart `ON_FAILURE`.
- Set the required env above as Railway variables (not committed files). Prefer `MASTER_CV_JSON` over a path inside the image.

Inbox cron (`railway.inbox-scan.toml`) is a **second** service: `npm run inbox:scan` at 05:00 UTC, `restartPolicyType = NEVER`. It does **not** present Bearer and does **not** call `ensureSecureStartup`, so a missing `TAILOR_API_KEY` will not crash-loop the cron job. Point that service at `railway.inbox-scan.toml` (do not add `cronSchedule` to `railway.toml` — `npm start` never exits).

## Rollback

| Method | Code | Secrets |
|--------|------|---------|
| Git revert the bad commit, push, let Railway rebuild | Previous tree | **Keeps current** Railway variables (including a rotated `TAILOR_API_KEY`) |
| Dashboard [Rollback](https://docs.railway.com/guides/deployment-actions#rollback) on a previous successful deployment | Previous retained image | Restores **that deployment’s custom variables**, including the old `TAILOR_API_KEY` |

After a **leak rotation**, do not use dashboard Rollback to return to a deployment from before the rotation. It goes live with the leaked key as soon as `/api/ready` passes, so there is no chance to put the new key back first. Use git revert and push.

Confirm after rollback: `/api/ready` 200, then smoke with the Bearer that matches the **currently set** `TAILOR_API_KEY`. If a leaked key was ever rotated out, also confirm that key gets **401** from `POST /api/tailor-cv`.

## Manual checks (owner)

These need production Railway access and live secrets; the agent cannot run them.

- Dashboard: web healthcheck is `/api/ready` (not `/api/hello`).
- After env edits, deploy and check that the new deployment reaches `/api/ready` 200 instead of exiting at startup.
- Rotation drill: new key on web + presenters, 401 with old Bearer, smoke with new.
- Decide whether deployed `RATE_LIMIT_SECRET_MAX` should stay 2 or be raised for BFF users.
