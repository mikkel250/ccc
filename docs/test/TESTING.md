# Testing reference

Testing guide for the CV Tailoring API. Update when new endpoints or test suites are added.

## Process: TDD

This project uses test-driven development for new behavior and bug fixes. Canonical agent rules live in `AGENTS.md` (Testing Philosophy).

1. **Red** — write a failing `tests/*.test.ts` case; confirm failure reason.
2. **Green** — minimal implementation to pass.
3. **Refactor** — clean up with the suite still green.

`npm test` is the red/green loop. Smoke and Playwright are post-green verification, not a substitute for the failing unit test.

## Prerequisites

| Requirement | Notes |
|-------------|--------|
| Node.js ≥22.0.0 | Same as production (Railway); `.nvmrc` present |
| `npm install` | From repo root |
| LLM API key | At least one provider from `.env.example` |
| Running server | Required for e2e and manual `curl` tests (not for `npm test`) |

## Environment setup

```bash
cp .env.example .env.local
```

At minimum, set one LLM provider key and a namespaced model:

```bash
ANTHROPIC_API_KEY=...
TAILOR_MODEL=anthropic/sonnet
```

All model identifiers use `provider/model` format (e.g. `anthropic/sonnet`, `openrouter/openai/gpt-4o`). Unnamespaced model names are rejected at startup.

**Env file gotcha:** Next.js dev (`npm run dev`) loads `.env.local`. The e2e script uses `dotenv` and reads `.env`. Keep keys in both or copy:

```bash
cp .env.local .env
```

## Start the server

```bash
npm run dev
# → http://localhost:3000
```

After changing `next.config.mjs` or `instrumentation.ts`, restart.

## Quick smoke checks

### Health

```bash
curl http://localhost:3000/api/hello
# → {"service":"cv-tailoring-api","status":"ok"}
curl http://localhost:3000/api/ready
# → 200 when auth, preloaded master CV, and Redis env are present; otherwise 503
```

### Validation (no LLM call)

```bash
# Malformed JSON → 400
curl -s -X POST http://localhost:3000/api/tailor-cv \
  -H "Content-Type: application/json" \
  -d 'bad'

# Missing jobDescription → 400
curl -s -X POST http://localhost:3000/api/tailor-cv \
  -H "Content-Type: application/json" \
  -d '{}'

# Empty jobDescription → 400
curl -s -X POST http://localhost:3000/api/tailor-cv \
  -H "Content-Type: application/json" \
  -d '{"jobDescription":""}'

# GET → 405
curl -s http://localhost:3000/api/tailor-cv
```

### Manual tailor (uses LLM + master JSON)

Use `npm run smoke`; it authenticates the request, validates both artifacts,
and writes files for operator review. Ad-hoc `curl` to
`POST /api/tailor-cv` is not a supported operator method (see product contract
and README). Keep curl examples limited to health checks.

---

## Unit tests

Fast, no server, no API keys:

```bash
npm test
npm run typecheck:tests   # tsc for tests/ (next build excludes tests/)
npm run lint              # eslint; production `any` and Jest/Vitest/Sinon imports are errors
# Optional live Upstash claim/processed (not CI). npm test does not load .env.
# Flag off skips the suite. Flag on fails if either Redis credential is missing.
RUN_INBOX_REDIS_TESTS=1 UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... npm test
```


| File | Covers |
|------|--------|
| `tests/env.test.ts` | Env var parsing, provider/model validation, `LLM_TIMEOUT_MS` catalog |
| `tests/llm-chat-dispatch.test.ts` | Provider dispatch, flex gating, `LLM_TIMEOUT_MS` abort |
| `tests/errors.test.ts` | Typed error classes (`RateLimitError`, `ServiceError`); `knownErrorClass`, the fixed list of class names a log may show |
| `tests/eval-architecture-docs.test.ts` | Eval architecture doc cross-references |
| `tests/eval-tailor-model-default.test.ts` | `TAILOR_MODEL` env contract; gitignored `eval-results/` checks skip when that directory is absent |
| `tests/e2e-tailor-cv.test.ts` | Smoke CLI: artifacts, redaction, curation mode, exit codes |
| `tests/smoke-helpers.test.ts` | Smoke artifact redaction + parity catalog/paths |
| `tests/smoke-runner.test.ts` | `verifySmokePipeline` library with mocked fetch |
| `tests/json-docx-builder.test.ts` | JSON→docx builder + regen CLI |
| `tests/curator-prompt.test.ts` | Curator prompt contract |
| `tests/ci-workflow.test.ts` | GitHub Actions CI workflow: lint + `npm test` + build on PRs/`main`; no live-secret jobs |
| `tests/scan-report.test.ts` | Security scan report helper: coverage floors, private-path refusal, findings printed without matched text |
| `tests/eslint-config.test.ts` | ESLint 9 flat config; `eslint-config-next` major matches Next 16 (native ESM, not FlatCompat) |
| `tests/next-config.test.ts` | Next 16 config: no custom webpack (Turbopack default); OTEL packages stay external |
| `tests/langfuse-otel.test.ts` | Lazy OTEL start gated on `LANGFUSE_TRACING`; real start exports to a local collector; bounded flush |
| `tests/markdown-docx.test.ts` | Legacy markdown→docx; `isValidDocxBase64` rejects unpadded / charset-invalid input |
| `tests/npm-test-script.test.ts` | `package.json` `test` script keeps quoted `tests/**/*.test.ts` glob for nested tests under npm |
| `tests/rate-limit.test.ts` | Dual IP + secret rate limits |
| `tests/gmail-oauth.test.ts` | Gmail OAuth URL, PKCE, callback, token exchange/refresh |
| `tests/gmail-http.test.ts` | Gmail JSON fetch timeout + shared JSON/MIME helpers |
| `tests/gmail-list.test.ts` | Recruiter-label resolve + `messages.list` |
| `tests/gmail-auth.test.ts` | `gmail:auth` / `gmail:list` CLI helpers |
| `tests/gmail-body.test.ts` | Gmail payload → JD (`text/plain`, else the local HTML-to-text converter) |
| `tests/gmail-message.test.ts` | Reply headers from a Gmail message resource |
| `tests/gmail-drafts.test.ts` | MIME + draft create vs thread reuse |
| `tests/inbox-processed-store.test.ts` | Claim SET NX vs token-owned processed mark; thread claim; crash recovery / Redis timeout results |
| `tests/inbox-redis-claim.integration.test.ts` | Opt-in live Upstash claim/processed checks (skipped unless `RUN_INBOX_REDIS_TESTS` is set; missing Redis credentials fail the file) |
| `tests/inbox-tailor.test.ts` | In-process strict tailor from labeled payload; lease renewal abort on lost claim |
| `tests/inbox-scan.test.ts` | Scan job: one thread draft, reuse, 422 skip, processed skip |
| `tests/inbox-scan-cli.test.ts` | `inbox:scan` preloads the master CV and exits non-zero on tailor, draft, or fetch failure |
| `tests/inbox-scan-railway.test.ts` | Railway cron toml vs always-on API toml |
| `tests/route.test.ts` | Auth, curator cutover, dual response |
| `tests/tailor-cv-validation.test.ts` | Request body + JD size validation |
| `tests/cv-pipeline/*.test.ts` | CV pipeline, one file per module in `app/api/lib/cv-pipeline/`: pack loading, text signals, the code check, prompts, answer parsing, the step runner, the orchestrator with stand-in models, the line repair, live wiring, assembly, `.docx` builders and reader, render. Invented pack in `tests/fixtures/cv-pack/`; no model is called |
| `tests/cli-provider.test.ts` | `cli` provider: enable flag, hosted and CI refusal, login check, allowlisted environment, prompt on stdin only, error kinds; runs a stand-in CLI (`tests/helpers/fake-cli.ts`) |
| `tests/cli-process.test.ts` | Spawning one CLI without a shell: stdin, output limits, and the process tree gone on timeout or abort |
| `tests/cli-tools.test.ts` | How Claude Code's stdout and login status are read |
| `tests/cv-eval-pipeline.test.ts` | `scripts/cv-eval-pipeline.ts` as a child process: output only under the real `tmp/eval/<name>/` (a link at any step of the path or at the summary is refused), no reuse of a case folder, flag and eval-set refusals, stop on SIGINT/SIGTERM/SIGHUP with a summary, nothing private on the console |
| `tests/cv-eval-baseline.test.ts` | `scripts/cv-eval-baseline.ts` as a child process: a fixed word instead of the error's text, a case that crashes does not lose the summary, an existing case folder is refused, a link at any step of the output path is refused, stop on SIGINT |
| `tests/cv-eval-set.test.ts` | Eval set reading and the helpers both eval scripts share (flags, case queue, unknown withheld examples, where a run writes: no link followed, every file created new) |
| `tests/cv-eval-blind.test.ts` | `scripts/cv-eval-blind.ts` as a child process: random A/B, judge order and folder names, only the repository's `tmp/eval`, document properties removed, PDF or text only (nothing written without a renderer or when a render fails), letters only when both runs have one, skipped cases counted by run, a posting other than the one a run used is refused, strict answer and key checks, set ids and counts only on the console. A stand-in renderer is used (`tests/helpers/eval-script.ts`); the one case with the real `soffice` is skipped without it |

---

## Blind comparison of two eval runs

Compares two runs under `tmp/eval/` (for example `baseline` and a pipeline run) without saying which is which. No model is called by the script.

```bash
npx tsx scripts/cv-eval-blind.ts prepare --left tmp/eval/baseline --right tmp/eval/<run> --out tmp/eval/<new name>   # [--set <eval-set.json>]
npx tsx scripts/cv-eval-blind.ts score --dir tmp/eval/<new name> --answers <answers.jsonl>
```

The run folders and `--out` must be below the repository's `tmp/eval/`, the only one git ignores. The eval scripts refuse any other folder, whichever folder they are started in.

`prepare` needs LibreOffice (`soffice` on PATH, or `SOFFICE_BIN`). Neither reader is handed a `.docx`.

1. `prepare` covers every case both runs have a `cv.docx` for, and stops if one of them is not in the eval set. It prints how many cases were left out because only the left run, only the right run or neither made a CV. The run scripts save the posting they used as `posting.txt` in each case folder; `prepare` refuses a case when a saved posting is not the one the eval set has now, and prints how many run folders have none (runs made before this was saved). `owner/` holds one folder per case with A and B as PDF (a letter that a run has only as text is `.txt` for both), and `FORM.md`. Without a renderer, or when a document cannot be rendered, it stops and writes nothing.
2. `judge/` holds two folders per case, the second with the order swapped. Every folder name is random, so nothing says which two belong together. **Give each folder to a fresh judge context**, with `judge/INSTRUCTIONS.md` and nothing else, and collect the JSON lines in one answers file: `{"folder":"<folder name>","winner":"first|second|tie","reason":"..."}`. Never give either reader `key.json`.
3. `score` prints per case which run won in each order (`split` when they disagree), totals, how often the first-shown document won and the skipped cases by run, and writes `score.json`. It refuses answers that name a folder of another comparison, an answer or key that names a JSON member twice, and a key without the skipped counts (made before they were added: run `prepare` again).

Document properties are blanked before rendering, but a difference in layout between two generators stays visible. So do tracked changes, if a document has any: the PDF shows them, and the judge's text leaves out what was deleted.

## Smoke (manual live API — not in `npm test` / CI)

```bash
npm run smoke -- http://localhost:3000
# optional JD override:
npm run smoke -- http://localhost:3000 path/to/jd.md
# optional flexible curation (category-style collapse allowed):
npm run smoke -- http://localhost:3000 path/to/jd.md --flexible
# one parity cell (nests under tmp/smoke/<provider>/<model>/; remaining catalog needs restart):
npm run smoke:parity -- http://localhost:3000
# equivalent:
npm run smoke -- http://localhost:3000 --parity
```

Requires a running server and `TAILOR_API_KEY`. Master CV (`MASTER_CV_JSON` / `MASTER_CV_PATH`) is the server's concern — smoke exercises it end-to-end via tailor. Asserts health/tailor/schema validation plus three strict artifacts: `tmp/smoke/<jd-slug>.curated.json`, `tmp/smoke/<jd-slug>.docx`, and `tmp/smoke/<jd-slug>.reply.txt` (from `replyText`). No judge model keys and no score-based exit. Default `curationMode` is `strict`; pass `--flexible` or set `SMOKE_CURATION_MODE=flexible`. Writes those files from the JD basename (does not overwrite other JDs with distinct basenames). Flexible runs also write `tmp/smoke/<jd-slug>.cover-letter.docx` when `coverLetter` is returned (missing/empty letters warn and skip). Like CV DOCX, cover-letter DOCX is written unredacted (`SMOKE_WRITE_UNREDACTED` remains specific to `curated.json`). Reusing a basename warns before overwriting its artifacts.

`--parity` / `npm run smoke:parity` writes the same artifacts under `tmp/smoke/<provider>/<model>/` using the tailor response `model`, plus `tmp/smoke/parity-status.json` (filled cell and pending `SMOKE_PARITY_MODELS`). One live `TAILOR_MODEL` per process — restart `npm run dev` to fill the next cell. Default smoke without `--parity` stays flat (`tmp/smoke/<jd-slug>.*`). Pin `TAILOR_REASONING_EFFORT` for fair A/B. Catalog is env-overridable; bare aliases fail closed.

## Gmail operator scripts (live Gmail — not in `npm test` / CI)

Requires a Google Cloud Desktop OAuth client with the Gmail API enabled. Tokens stay in env; do not commit them.

```bash
npm run gmail:auth   # loopback consent; writes GMAIL_REFRESH_TOKEN= to a mode-0600 file and prints that path
npm run gmail:list   # lists { id, threadId } for GMAIL_RECRUITER_LABEL
npm run inbox:scan   # requires INBOX_SCAN_ENABLED=1; preloads MASTER_CV_* in this process, then tailor labeled mail; create or reuse a Gmail reply draft
```

Railway (M8.6): add a **second service** from this repo, set its config-as-code path to `railway.inbox-scan.toml`, and copy the same secrets (`GMAIL_*`, `MASTER_CV_*`, LLM keys, Upstash). That service runs `npm run inbox:scan` at 05:00 UTC and must exit. Do not put `cronSchedule` on the always-on API `railway.toml`.

Mechanical regen (no LLM):

```bash
npm run regen-docx -- curated.json out.docx --builder-version=1.0.0
```

### Playwright (automated HTTP)

```bash
npm run test:e2e
```

Bearer required (or `TAILOR_AUTH_INSECURE_BYPASS=1` with `TAILOR_API_KEY` unset for local/dev/test bypass cases — hard-blocked in production-like deploys). Optional LLM path gated by `RUN_E2E_LLM_TESTS=true`.

---

## GitHub Actions (CI)

`.github/workflows/ci.yml` runs on pull requests and on pushes to `main`: `npm ci`, `npm run lint`, `npm test` (includes `typecheck:tests` via `pretest`), and `npm run build`. It does not invoke smoke, Playwright, or `RUN_INBOX_REDIS_TESTS` — those need secrets or a running server.

`.github/workflows/security.yml` runs the security scans and their self-test as separate `scan (...)` jobs. See [security-scans.md](./security-scans.md).

## Suggested test order (before a PR)

```bash
npm test                    # 1. Unit tests (no live smoke LLM)
npm run build               # 2. Production build
npm run lint                # 3. Lint
npm run dev                 # 4. Start server (separate terminal)
curl http://localhost:3000/api/hello   # 5. Liveness
curl http://localhost:3000/api/ready   # 5b. Readiness (503 if auth/master/Redis env missing)
npm run smoke -- http://localhost:3000 # 6. Live dual artifacts (operator review)
npm run test:e2e            # 7. Playwright HTTP
```

When leaving local-only: coordinate CCC `Authorization: Bearer` with this API cutover. Rotate `TAILOR_API_KEY` on suspected leak (API + CCC together).

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| `/api/hello` returns 500 HTML | OTEL/grpc bundled in dev | Restart dev server |
| `/api/ready` returns **503** | Missing `TAILOR_API_KEY` / master CV preload / Redis env | Check `.env.local` and wait for startup preload |
| **401** on tailor-cv | Missing/wrong Bearer | Set `Authorization: Bearer $TAILOR_API_KEY` |
| **400** on tailor-cv | Malformed JSON, oversize body/JD, or missing IP | Check body + `x-forwarded-for` |
| **405** on tailor-cv | Wrong HTTP method | Use POST |
| **422** | Curator JSON/schema/builder failure | Inspect server logs (no PII payloads); retry |
| **429** | Dual rate limit | Check `RATE_LIMIT_MAX` (per `session:<id>` or IP) / `RATE_LIMIT_SECRET_MAX` (global) |
| **503** | Master CV unavailable / Redis / LLM | Check `MASTER_CV_*`, Upstash, provider keys |
| Empty or invalid `.docx` | Builder or curator failure | Prefer `npm run smoke`; check `builderVersion` |
| Langfuse shows raw master/curated | Redaction not applied | Confirm tailor uses redacting tracer path (R8b) |
