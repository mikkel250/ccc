---
title: "chore: Finish line for CCC as a personal in-field tool"
date: 2026-12-25
type: chore
topic: finish-line
---

# chore: Finish line for CCC as a personal in-field tool

Written by hand during a time-boxed project review on 2026-12-25, not through `/ce-plan`. It is a queue for the operator, not a Drain target. Promote an item to its own `lfg` row on the [board](./README.md) when it is ready for an agent.

## Where the project stands

Checked on `origin/main` at `e5f8c62`:

- `npm run lint`: 0 errors. `npm test`: 988 tests, 985 pass, 3 skipped, 0 fail.
- Every build milestone on the board is merged: the #38 leftover (PR #45), M7 (#46), M8.1 (#47), M8.2 (#48), M8.3 (#49), M8.4 (#50), M8.5 (#51), M8.6 (#52) and per-user rate-limit keys (#76). The board still said `in progress` for eight of these until this review.
- A static check of each plan's units against the code found all of them present (no per-plan test rerun). Two deviations from the plans are listed in step 3.
- `todos/` has no open item. The one open residual review finding (eval-parse tests) was closed by PR #45.
- Seven pull requests and five issues are open. Two of the issues are already fixed on `main`.

Not checkable from the repo: whether the Railway deploy and its cron service are live, and whether real recruiter mail has produced a draft.

## Finish line

CCC is finished as a personal tool when all three hold:

1. A recruiter email labeled in Gmail becomes a reply draft with the tailored CV attached while the laptop is closed, and a rerun does not create a second draft.
2. In-field `strict` smoke CVs clear the submit bar in `STRATEGY.md` on the operator's read.
3. No open pull request or issue is left undecided. Each is merged, closed, or parked on the board.

## Work, in order

### 1. Go-live check (operator)

- Railway web service: `GET /api/ready` returns 200 and the healthcheck points at it.
- Railway second service: uses `railway.inbox-scan.toml` for the cron. `railway.toml` carries no cron schedule.
- Both services have the variables listed in `.env.example` (tailor key, master CV, Upstash, Gmail OAuth, model settings).
- Label one real recruiter message, wait one cron tick, and confirm the draft sits in the thread with reply body and `.docx`. Trigger a second scan and confirm no second draft.
- Record the result in `docs/test/TESTING.md` and on the board.

### 2. Merge queue (owner merges; `main` is PR-only)

CI is green on all seven as of 2026-12-25. Suggested order:

| PR | Change | Size | Note |
|----|--------|------|------|
| #84 | Fail closed when production omits `TAILOR_API_KEY` | +417/−13, 9 files | Security. Merge first; it unblocks #87. 10 commits behind `main`. |
| #85 | Remove pre-curator tailor dead code | +13/−3456, 28 files | Largest diff. Check the deletions against offline callers such as `scripts/seed-eval-results.ts`. 10 behind. |
| #86 | Docs: agent instruction drift cleanup | +33/−35, 14 files | Docs only. 10 behind; refresh if GitHub reports a conflict after #85. |
| #92 | Tests: master CV path guards, Langfuse OTEL early exit | +128/−13, 3 files | Current with `main`. |
| #93 | Tests: production guards for tailor logs, trace timeouts | +52/−0, 3 files | Current with `main`. |
| #91 | CE workflow: review pins, ship without babysit | +111/−35, 8 files | Tooling only. |
| #83 | Next 16.4 and OpenTelemetry 0.301 | +1282/−554, 17 files | Conflicts with `main`. Rebase last. `tests/eslint-config.test.ts` pins `eslint-config-next` to the same major as `next`, so both must move together. |

### 3. Code follow-ups (agent work once unblocked)

- **GitHub #87, minimize the `/api/ready` body.** Blocked on #84 by the issue's own note. Then: a failing test that the body is only `{ service, status }` for both 200 and 503, per-check results logged server-side, `docs/api/API.md` updated. Files: `app/api/ready/route.ts`, `app/api/lib/readiness.ts` and their tests. Add it to the board as an `lfg` row when #84 merges.
- **GitHub #88, same-major dependency bump.** Blocked on #83.
- **M8.2 acceptance mismatch (owner decision first).** The Gmail auth plan's AE1 says the refresh token never goes to stdout. `scripts/gmail-auth.ts:207-208` prints `GMAIL_REFRESH_TOKEN=<token>` when `GMAIL_REFRESH_TOKEN_OUTPUT_PATH` is unset, and `tests/gmail-auth.test.ts:128-162` asserts that. Decide whether to require the output path or to amend the plan. This is a secret-handling choice, so this review did not change it.
- **Rate-limit plan leftover (small cleanup).** The per-user rate-limit plan's U1 says to drop the unused third argument of `checkRateLimit`. It still takes three at `app/api/lib/rate-limit.ts:306-310`, `app/api/lib/tailor-pipeline.ts:178-182` and `scripts/verify-rate-limit.ts:42,53`. The behavior and its tests are in place.

### 4. Issue hygiene (owner)

- **#39** is fixed on `main` by commit `37dd928`. `tests/e2e-tailor-cv.test.ts:579` covers "exits 0 when local MASTER_CV_* is absent". Close it.
- **#37** is fixed on `main`. `DEFAULT_JUDGE_MAP` and `getJudgeMap` no longer appear in `app/`, `scripts/` or `tests/`, and `app/api/lib/eval-schema.ts:6` records the retirement. Close it. `scripts/seed-eval-results.ts` still exists; whether to retire it is a separate decision.
- **#89** is unconfirmed. Pull the production Langfuse prompt `cv-curator-json` and check for the `ccc-curator-contract/strict-v1` marker. Then close the issue or open a fix with a regression test.

### 5. Quality bar (operator, owned by `STRATEGY.md`)

- Run `npm run smoke` on current in-field job descriptions and read the artifacts.
- Dial the `strict` prompt until the CVs clear the submit bar.
- Then use the M7 parity matrix to cheapen the call (lower `TAILOR_REASONING_EFFORT`, smaller model) without losing the bar.
- No judges on the tailor path.

### 6. Not part of the finish line

M3 flexible and cover letter, tenure honesty guardrails, the judge bakeoff and the full product vision (frontend, multi-user, learning system) stay parked. See the "Not working on" list in `STRATEGY.md`.

### 7. Housekeeping

- If `npm run lint` dies with "Converting circular structure to JSON", `node_modules` has drifted from the lockfile. Run `npm ci`. This review hit it: `eslint-config-next` 16.2.6 was installed against a pinned 15.5.29.
- More than twenty merged local branches and five old stashes remain in the local clone. Prune when convenient.
- `STRATEGY.md` was last updated 2026-09-13. Refresh it when the submit-bar status changes.

## What this review changed

- Reconciled the board with the merged pull requests and pointed Active at this plan.
- Closed the eval-parse residual review finding.
- ESLint now ignores the gitignored `tmp/` directory, which removes seven warnings from local scratch files.
