# Progress: CV pipeline (started 2026-12-31)

Working notes for the [CV pipeline plan](./2026-12-31-001-feat-cv-pipeline-plan.md), kept current so a new session can pick up. No private text here: no pack content, no generated documents, no client names.

Integration branch: `feature/cv-pipeline` (API repo). Frontend security branch: `ci/security-scans` in `~/coding/worktrees/ccc-frontend/security-scans`.

## Done

- Read `AGENTS.md`, `STRATEGY.md`, the plans board and the finish-line plan.
- Branch `feature/cv-pipeline` from `chore/completion-plan-2026-12-25`, with PR #84 (fail closed without `TAILOR_API_KEY`) and PR #85 (dead pre-curator code removed) merged in. Tests and lint were green after the merges.
- Langfuse check: the project the local `.env` points at has no `cv-curator-json` or `cv-curator-flexible-pivot` prompt (both 404 on the `production` label; the only prompt there is an old `cv-tailor-system`, which current code never fetches). So with these keys the code prompt is what runs. Whether Railway uses the same Langfuse project could not be seen from here (operator check, listed in the final report).
- Tools installed for the render step: LibreOffice and poppler (Homebrew).
- CLI probes on this machine (2026-12-31): `claude -p` works with tools off and reports a Max subscription login; `pi -p --no-tools ... --mode json` works with the `openai-codex` provider; Cursor's `agent -p` works on the Auto model (the named-model allowance was used up); `codex` is not installed.
- Pack: five source files present; six finished applications copied into `examples/` from the owner's read-only folder; the reference example's public job posting saved beside it.
- Design written (plan file) and shared contracts in `app/api/lib/cv-pipeline/types.ts`.
- Two invented test JDs added (support, product).

## In progress

**Latest, 2027-01-02.** Start here; the notes below are older.

- **Owner:** another project has priority on the Claude quota. One Claude worker at a time, check `claude -p '/usage'` between units, pause this goal if it uses the quota fast.
- **Quality round 2 is merged into `feature/cv-quality-2`** (repair step, page-sized word targets, blind comparison script). One PR to `main`, with `review-pr --full`.
- **Thin CVs were mostly a wrong target.** A full page in this layout prints about 320 words; the old targets (600 on one page, up to 950 on two) did not fit. Targets are now 230 and 700 to 750, and count only the draft's own lines. The planner is told the target. A `condensed` role may shrink to its title line to fit the page. The first diagnosis (planner picks too few facts) was wrong, and the code that added facts to a plan was removed before merging.
- **Blind set:** `tmp/eval/blind1/` and `r4-sonnet` are stale. New run `r5-sonnet` in the repair worktree at `a2f5189`; then prepare, judge with Astra (one fresh context per folder), and the owner's form.
- **Seven-job run `r5-sonnet`** (`a2f5189`): 7 of 7 `ready`, every page limit held, 194 to 282 s and $0.67 to $1.01 API-equivalent each (subscription, $0 spent).
- **Blind comparison judged** (`tmp/eval/blind2/`, Astra at high, one fresh context with no tools per folder): the new pipeline won 6 of 7 in both orders, v1 won none, the restaurant job split. The owner's read (`tmp/eval/blind2/owner/FORM.md`) is still to come and is the final call.
- **PR #109** (quality round 2): full review done, every finding fixed, Astra's recheck closed all but one small gap, fixed with a test. Merge when CI is green on the final head.
- **Pause after #109** (owner's other project has the quota). Resume with the wiring.
- **Then** the `TAILOR_PIPELINE=v2` wiring, the restaurant CV (the judge found little evidence of management results in it), and the writer matrix if quota allows. Dependabot PRs #104 to #108 wait until after that.

**Back on Fable, 2027-01-01.** The Astra shift is over ("Shift results" below has what it did). State:

- **Quality round 2 (2027-01-01, evening), not merged yet.** PR #103 is merged (`54f4ef3`). Two pushed unit branches, each from `main`; parent reran lint, tests, build and semgrep on both heads, all clean:
  - `unit/u5-repair` at `2f95295` (2,629 tests): one line-level repair after the verify step with a second verify of what changed, single-word last lines shortened in the same call, projects printed in the plan's order, LinkedIn link kept on support CVs, a thin-CV warning, first person allowed in the summary, listed skills no longer reported by the reviewer. Astra reviewed `54f4ef3..360e8e7`: 1 P0, 4 P1, 3 P2, all fixed in `360e8e7..2f95295`. **The required Astra recheck of that fix diff is pending** (Codex was at 92% of its window, reset about 22:24). Inputs: `tmp/review/u5/repair/` (`fix.diff`, `src2/`, `astra.md`, `test2.log`), brief `tmp/review/u5/brief-repair-2.md`.
  - `unit/u5-blind` at `1aa65a0` (2,538 tests): `scripts/cv-eval-blind.ts prepare|score`. Parent read it, **no independent review yet** (`tmp/review/u5/blind/pr.diff`, `src/`).
- **Seven-JD run on `2f95295`** (`tmp/eval/r4-sonnet/`, Sonnet at high): 7 of 7 `ready` (was 4), no errors, every page limit held, 216 to 295 s and $0.71 to $1.02 API-equivalent per application (subscription, $0 spent). Still weak: the restaurant CV has 217 words against a 600 target and the support and product CVs are also under target, so the thin-CV warning alone does not make the writer add facts; a few single-word last lines remain.
- **Blind comparison prepared, not judged:** `tmp/eval/blind1/` (today's v1 as left, `r4-sonnet` as right; letters compared in 3 of 7). `owner/` is for the owner, `judge/` for a model of another family, `key.json` for neither.
- **PR #103 ready at the end of 2027-01-01's second session.** Three fix rounds done (briefs and notes in `tmp/review/u4/`), then six small leftovers from Astra's last check fixed in the session (`tmp/review/final/`), `main` merged in. Declined with a reason: R9 and N22 (earlier rounds). Parent's run on the merged tree: lint clean, 2,516 tests passing with 8 skipped, build clean, five security scans clean.
- **The pipeline is not on any route yet.** v1 stays the default until the blind comparison; merging #103 changes nothing the app does today.
- **CLI role-tag hole closed** in `cli-provider.ts` (`formatCliPrompt` escapes role tags in message text).
- **New behavior for the owner to confirm:** a model-chain or blocking-kinds setting that is present but blank stops the run; a draft is limited to 600 lines and 3,000 citations; a company or role name with no letter in it excuses no number.
- **Frontend: every open PR is merged or superseded.** #67 (security scans), #68 (ten older PRs: #37, #39, #41, #52, #61 to #66), #70 (`better-auth` 1.7.32, with #59 and #60), #73 (Next.js 15.5.31, five high advisories; finishes Dependabot's #69 and #72). `main` is green.
- **Left for the owner, both repos together:** two P2 and three P3 review notes on the Cursor workflow files (`.cursor/commands/lfg-tiered.md` ships a partial plan when one task is blocked; `ce-code-review-tiered.md` can let Sonnet review its own code in a mixed-model build). Declined in #68 because the files must match the backend copy.
- **Privacy note:** two short wording examples in `tests/cv-pipeline/pack.test.ts` (no names) had been copied from the private pack. They are invented now, but the old text stays in this public branch's history.
- **Pack manifest written** (`pack.json` in the pack, outside git): the two fact files are tied to their projects and the reference example is set. Client names are empty (owner question below).
- **Seven-JD run on Sonnet at high effort** (`tmp/eval/r2-sonnet/`, code before the U4 fixes): 4 `ready`, 3 `needs_review`, every CV within its page limit, every letter one page, 190 to 290 s and $0.66 to $0.98 API-equivalent per application (subscription, $0 spent). All three `needs_review` results are real catches that arrive after the one revision: a number in the summary without its citation, two letter sentences with tools the cited facts do not name, one bullet that joins two facts into a claim neither makes. Parent's read of the reference application (evidence, not proof): the letter opens on a real incident and reads like the owner's examples; the CV is specific and honest. Weaknesses for quality round 2: (1) a late check or verify failure has no repair, so a one-line fix becomes `needs_review`: add one repair call limited to the failing lines, then check and verify again; (2) projects print in master order, so the project the job wants can sit last in the role; (3) up to 13 single-word last lines on one CV; (4) one CV summary in first person beside impersonal bullets; (5) the newest role takes most of page one for non-engineering jobs.
- **Frontend #38 and #40 merged** after the Opus review (no P0 or P1; the P2 and four small P3s fixed, each new assertion seen failing first; one P3 declined: port and credentials are caught by the CI job itself). CI green on `main` after #38. Worktrees and local branches removed.

Next: Astra recheck of the repair fixes and a review of the blind script, merge both through one PR, judge `blind1` with Astra, have the owner fill in the form, decide on the thin CVs and the writer matrix, then the `TAILOR_PIPELINE=v2` wiring.

### Original handoff (superseded)

1. **PR #97 (security scans).** Fix worker finished at `e3bff84` in `~/coding/worktrees/CCC/security-scans`, not pushed. The parent has not rerun anything at that head yet. Rerun lint, tests, build, `npm run security` and the self-test there, do the privacy check on the diff, push, answer the three CodeRabbit threads, run one Astra recheck on `e5a6f2c..e3bff84`, merge when CI is green on the final head. Then side-lane steps 3 to 5. Worker notes: `tmp/handoff-notes.md` in that worktree.
2. **U2 (fact checks).** Redesign finished at `9a1637b`; the worker reports lint, build and 1780 tests passing. The parent has not rerun them. First load the real pack and look for characters outside the checker's closed set (the worker's main open risk: an arrow or a comparison sign inside a fact blocks every line that cites it, and a revision cannot fix that). Then one Astra review plus one adversarial pass of `ac0cd41..9a1637b`, then merge into `feature/cv-pipeline`.
3. **U1 (`cli` provider).** Round 3 finished at `ce44c2a`; the worker reports lint, build and 1385 tests passing. The parent has not rerun them. One Astra recheck plus adversarial pass of `d18e2ea..ce44c2a`, then a live check against the real `claude` and `pi` binaries. The rule in the table below still holds: if the recheck finds new gaps in the same contracts, ship `cli/claude` alone.
4. **Wiring.** See "First end-to-end run" below. After U1 and U2 are merged, bring the two wiring commits over and adapt them to the redesigned checker.
5. **Quality round 1**, starting from the observations in "First end-to-end run".

Usage: the Claude five-hour limit ran out twice with four Fable workers at once. Keep to one Fable worker at a time, routine fixes on the mid model, reviews on Astra (Codex account, not affected by the Claude limit).

**Unit branches** (local only, not pushed), worktrees under `~/coding/worktrees/CCC/`:

| Unit | Branch, worktree | State |
|---|---|---|
| U1 `cli` provider | `unit/u1-cli-provider`, `u1` | Round 3 done at `ce44c2a` (decisions 27 to 31 and the smaller items; worker notes in `tmp/handoff-notes.md` in the worktree). Not yet rechecked by Astra, not yet run against the real binaries by the parent, except that `cli/claude` at an earlier commit (`a795fd1`) carried the first end-to-end run. Known and documented: a reworded usage-limit message from a CLI counts as a plain failure until `CLI_USAGE_LIMIT_PATTERNS` is updated; Pi's login rule was checked against Pi's docs and source, not a live `pi`. If the recheck finds new gaps in classification or in Pi's success rule again, ship `cli/claude` alone and drop Pi and Cursor from this unit |
| U2 pack loader and checks | `unit/u2-fact-checks`, `u2` | The recheck and the adversarial pass of `edb0f06..4bfd870` both blocked it (`tmp/review/u2-recheck.md`, `tmp/review/u2-adversarial.md`: 13 false passes, among them a client name split by an invisible character, a JD number passed off through "we", a yearly saving restated as monthly). Because those were new gaps in the same contract, the tracing check was redesigned over a closed character set with rules R1 to R12: done at `9a1637b` (worker notes in `tmp/handoff-notes.md` in the worktree). Not yet reviewed. Known limits the worker lists: counted nouns, percentages and hedge reach are best effort; a client name with an accent added or dropped is not caught; a shortened company or role name can raise a false alarm. The model verify step (below) is the second line for meaning |
| U3 documents and rendering | merged | **Merged into `feature/cv-pipeline`** at `6341d01` after the round 2 recheck closed all six findings; its two residual points were handled (alias entry names refused in `aeffc82`; the block-buffer bound is documented, decision 32). `assemble.ts` now drops a link the document guard would refuse |

Reviewers cannot read git ranges: give them a diff file and a detached source snapshot, as in `tmp/review/`.

**U4 on `feature/cv-pipeline`** (parent session, each with tests that were checked by breaking the code on purpose):

- Done: role-kind configs (`config/cv/role-kinds/`), step prompts (`prompts.ts`), answer validation (`parse.ts`), step runner with model chain, retries, telemetry and cost estimate (`step-runner.ts`), orchestrator (`pipeline.ts`: plan, write, check, review, one revision, layout fit, `ready` or `needs_review`).
- Also done: `assemble.ts` (draft and pack to printable documents and curated JSON; bare web addresses get `https://`, anything that is not a web address prints as plain text), `.env.example` entries for the `CV_PIPELINE_*` settings, `STRATEGY.md` and the plans board updated.
- Verify step added (`5cefb32`): after the code check, one model call judges each final line against the facts it cites and can only fail a line, never pass one the code check failed. Settings `CV_PIPELINE_VERIFY_MODELS` and friends are in `.env.example`.
- Live wiring exists but is not on this branch: see "First end-to-end run". Still to do: the private pack manifest review, and moving the wiring here after the U1 and U2 merges.
- The two invented pipeline JDs moved to `knowledge-base/test-jds/pipeline/`: the legacy eval test expects results for every file directly under `test-jds/`.
- U4 has had no independent review yet. It needs one Astra review, with an adversarial pass (prompts and orchestration decide what reaches a document).

**Baseline is done.** All seven JDs ran through today's pipeline (`scripts/cv-eval-baseline.ts`, configured model, reasoning effort `high`); documents are under `tmp/eval/baseline/<case>/`, outside git. Cost about $0.09. The private eval set (seven JDs, baseline mode per JD, examples to withhold) is at `<pack>/eval-set.json`.

Notes for the merge and for U4, from the U2 worker's first report (some change with the fixes; read `tmp/u2-fix-notes.md`):

- Loaders are async and throw `ServiceError`; `loadPack(dir, { extractDocxText })` needs the extractor from U3. `loadRoleKinds()` throws until `config/cv/role-kinds/` has files.
- Fact ids are 0-based (`e0.s0.b0`); project scope is `project:e0.s0`. Guide files are not citable unless also listed under `docs` in the manifest.
- Before wiring U4: run `loadPack` on the real pack and read the avoid list and the generated banned rules. After the fixes every quoted phrase in an avoid section is banned, single words included, so expect to tune the pack's wording, not the code.

## Astra shift (owner, 2027-01-01)

The owner is running this goal on Astra for a while to save Claude quota, then switching back. This section overrides "Fable runs the session" in `AGENTS.md` for a session started on Astra; everything else in `AGENTS.md` still applies (hard stops, privacy, never write on `main`, tests first).

**Who reviews what during the shift**

- Code written by Claude-family models (everything up to the commits named under "In progress") is reviewed by Astra, as before. Those reviews count.
- Anything the Astra session or its subagents write gets its independent review from Opus (`pi-claude-cli/claude-opus-5-6:xhigh`, fresh context) when the owner switches back. Astra does not count as the reviewer of its own work.
- So: list every Astra-authored commit range in the table at the end of this section. Astra-authored work may be merged into `feature/cv-pipeline` with its Opus review pending. It does not merge to `main` until that review is done and its findings are handled.
- For a PR to `main` with Astra-authored commits, `review-pr` takes `--author-family openai`.

**Models and quota**

- All work stays on Codex for this round (owner, 2027-01-01). Launch no Claude subagents during the shift.
  - Astra (`openai-codex/gpt-6.3-astra:high`): the session, decisions, triage, the reviews of Claude-authored code, and code where a subtle bug is costly (the fact checks, the `cli` provider, prompts, orchestration).
  - Sol (`openai-codex/gpt-6.2-sol:high`): mid-sized work, meaning well-specified implementation and routine review fixes, through a `worker`.
  - Luna (`openai-codex/gpt-6-luna:medium`): small work, meaning searching, log reading and extraction, through a `scout`.
  - These are the `high`, `mid` and `small` entries the session prompt's `adaptive_models` table shows for an OpenAI-family session; if the table differs, the table wins. Never a `*-fast` variant.
- For quota-heavy full reviews, consider distributing work across the two Codex accounts in advance where configured routing allows (owner, 2027-01-01). Ordinary batches like the five focused passes here are fine on one account. Do not switch accounts to get around a limit; if the configured one runs out, record the state here and stop. This does not change the product’s one-account rule.
- Product eval runs on `cli/claude/...` draw on the Claude quota: at most three single-JD runs during the shift. After the live check of `cli/pi/openai-codex/...` passes, use that for further runs.

**Work, in order** (the numbered resume list under "In progress" has the paths and commit ranges)

1. Rerun lint, tests and build at the three worker heads: `ce44c2a` (U1), `9a1637b` (U2), `e3bff84` (PR #97, plus `npm run security` and the self-test). Nobody but the workers has run them there.
2. PR #97: recheck the fix diff `e5a6f2c..e3bff84`. If it is clean: privacy check, push, answer the three CodeRabbit threads, merge when CI is green on the final head (all of it is Claude-authored, so the Astra review is the required one). If it needs fixes, make them, list them below and leave the merge for the Opus review. After a merge, continue with side-lane steps 3 to 5.
3. U2: check the real pack for characters outside the checker's closed set, then review plus adversarial pass of `ac0cd41..9a1637b`.
4. U1: recheck plus adversarial pass of `d18e2ea..ce44c2a`, then the live check against the real `claude` and `pi` binaries.
5. Triage the U1 and U2 findings against the code and fix the valid P0 to P2. Both units have been blocked three times, so apply the stop rule strictly: one fix round each, no further review rounds by Astra (Opus reviews the fixes). For U1, if the gaps are again in failure classification or Pi's success rule, ship `cli/claude` alone and drop Pi and Cursor from the unit. For U2, a limit that the model verify step covers can be documented instead of patched; record which.
6. Merge U1 and U2 into `feature/cv-pipeline`, move the two wiring commits over from `wip/wiring`, adapt `live.ts` to the redesigned checker, and rerun the trial.
7. Quality round 1 from the eight weaknesses under "First end-to-end run". Prompts stay portable across providers; do not tune them to one model.

Do not start the blind comparison during the shift: its judge must be a different family from the writer models under test, and it needs the cross-family setup decided with the Claude session back.

**Shift results (2027-01-01)**

- Merged `origin/main` including PRs #96 and #97 into the pipeline (`a7502d4`). Kept the two unused modules deleted, retained the document dependencies and excluded ignored `tmp/` artifacts from the production TS build. All 289 initial build errors were from detached snapshots and local scratch files. No tracked source was excluded.
- U1 `2155eb2` and U2 `ce4dc54` merged as `b230ec6` and `5de1987`. Parent reran lint, tests and build: 1,241 and 1,797 passed respectively, eight skips each. Claude is the sole local provider. Cherry-picked `64d79b2` and `5448ff3` as `b8678a5` and `35ec418`. The live checker signature was compatible without changes.
- First integrated trial `tmp/eval/astra-wiring/`: 226 s, two CV pages, one letter page, `needs_review` with four project-scope errors and six warnings. The integration checks also found ten CLI log-capture failures after the logging format change and Semgrep findings. `afd0712` fixed the capture, sanitized evaluator failures and addressed the scanner findings; two narrow regex exceptions documented in `docs/test/security-scans.md`.
- Quality round 1 `4eb71a4..77d35cb`: support sections and links, normal name case, copied punctuation, scoped project evidence, tighter bullets, summary and letter guidance. `tmp/eval/astra-quality1/`: 197 s, **ready**, five successful steps, two CV pages and one letter page. Both experience headings present, no em dashes in either PDF. Two warnings remain: reviewer concern on the opening letter paragraph and one CV orphan. Both trials used Claude Sonnet at high effort on subscription (2 of 3 allowed; $0 incremental API spend). This is one invented JD, not a blind quality verdict.
- Parent checked `77d35cb`: lint, build, 2,179 tests passed (3 skipped), all local scans and self-test passed. The private pack loads without a manifest; do not assume client-name rules or a reference example are configured. U4 still needs independent review. The live evaluator is wired, not the public route.
- Draft PRs: [API #103](https://github.com/mikkel250/ccc/pull/103) and [frontend #67](https://github.com/mikkel250/ccc-frontend/pull/67). Both need `review-pr --author-family openai --full --skip grok --background` from the respective checkout after the shift. Do not merge before independent review.
- Frontend `4fa3c0b`: all seven GitHub checks passed. Parent verified npm ci, Prisma validation, lint, typecheck, 270 tests, build, pinned security scans and self-test. Trivy went from 17 HIGH and one CRITICAL to zero: compatible transitive updates plus scoped overrides under Prisma config and Next. Check those overrides when upstream pins change. Seven historical Gitleaks reports traced to two synthetic fixtures; only those exact historical fingerprints with matching full-line digests are exempt. Seven moderate npm advisories remain. No settings changes.
- Queue triage: owner authorized safe merges. `review-pr` currently selects Claude as lead, so new mandatory PR reviews must wait until the Codex-only shift ends. Backend #84–86 and #91–94 need base updates; #85 and #86 conflict. #98 fails on an OpenTelemetry peer conflict, #101 on TS2769 in `llm.ts`; #99, #100 and #102 are unreviewed major updates. Frontend #39 and #41 conflict, #60 fails registration tests; no remaining PR had a verified current required review. No settings changes.

**Earlier shift checkpoint (superseded)**

- Parent reran lint, tests and build at all three clean heads. U1 `ce44c2a`: 1,377 passed; U2 `9a1637b`: 1,780 passed; #97 `e3bff84`: 1,030 passed. Each had eight skips and no failures. Logs in each worktree's `tmp/astra/`.
- #97 `npm run security` and `bash scripts/security/selftest.sh` passed locally. Local zizmor 1.34.0 vs CI pin 1.33.1; no local online audits (`GH_TOKEN` unset). CI still required on the final head.
- Loaded the real pack with U2 and the U3 extractor: 529 facts, no disallowed characters after checker normalization and no digit/superscript pairs. No pack edits needed for this check.
- Launched five fresh Astra reviews using `reviewer` agents, with the adversarial skill for the two adversarial passes. Diff files and source snapshots are in `tmp/review/astra/{security-scans,u2,u1}/{fix.diff,src/}`; #97 also has `full.diff` for privacy review.
- Both live U1 probes at `ce44c2a` returned the requested sentinel via `callCli` at medium effort: Claude Sonnet (Max login confirmed) and Pi `openai-codex/gpt-6.2-sol`. No JD runs or API spend. The earlier trial’s two “zero” phrases each match a source fact verbatim through the next four words. The saved artifacts lack citation IDs, so this establishes source support, not which fact the writer cited.

- PR #97 merged at `db042c9` after all seven checks passed, the privacy check was clean and the three CodeRabbit threads were answered. CI and Security passed on `main` (runs 53064769180 and 53064769106). CodeRabbit skipped the final push after reviewing the earlier head. Review reports saved under `tmp/review/astra/{security-scans,u1,u2}/`. No settings changed: `AGENTS.md` forbids ruleset edits. A dry merge of `origin/main` into the integration branch predicts conflicts in `AGENTS.md`, `package*.json`, and two deleted modules (`knowledge-base.ts`, `langfuse-prompts.ts`). No merge started.
- U1 stop rule triggered. Ship Claude alone: remove Pi and Cursor adapters and config, test rejection before spawn, retain common guard tests on Claude. Fix `Error: quota exceeded` classifying an echoed prompt `quota exceeded` as a limit. No Pi evals. The U1 worker launch was rejected before execution (adaptive profile disallows `cwd` override). Next launch: specify the absolute worktree path in the task text, not an override. U2 needs the seven distinct cases below. No further Astra review rounds; Opus reviews the fixes after the shift.

**Astra-authored work awaiting Opus review**

| Branch | Commit range | What | Merged into `feature/cv-pipeline`? |
|---|---|---|---|
| `feature/cv-pipeline` | `e35d308..73ee0c9` | Progress notes only | Yes |
| `feature/cv-pipeline` | `a7502d4` | Main merge resolution and ignored scratch files | Yes |
| `unit/u1-cli-provider` | `ce44c2a..2155eb2` | Claude only, wrapped echo protection | Yes |
| `unit/u2-fact-checks` | `9a1637b..ce4dc54` | Seven tracing fixes | Yes |
| `feature/cv-pipeline` | `35ec418..77d35cb` | Integration fixes, shared display fields, quality prompts | Yes |
| `feature/cv-pipeline` | `1510476..1e9e6c2` | Linux CI caught a fast exit with empty stdin before pipe finish. Only a successfully spawned process with zero input bytes is exempt from the flush check. | Yes |
| Frontend #38 | `3ba5c4a..7ec1292` | Test parsed Postgres service and active ordered workflow commands; use patched js-yaml | Separate repo, pushed |
| Frontend #40 | `d263c92..9d35241` | Exercise configured registration gate in memory and quote recursive test glob | Separate repo, pushed |
| Frontend `ci/security-scans` | `8df8132..4fa3c0b` | Scans, pinned CI, compatible lock updates, scoped overrides, historical fixture exceptions and self-test | Separate repo, draft #67 |

## First end-to-end run (2026-12-31)

The pipeline ran from JD to rendered pages for the first time, on one invented JD (the support one), with every step on `cli/claude/sonnet`.

- **Where the code is.** Worktree `~/coding/worktrees/CCC/wiring`, branch `wip/wiring` (local, not pushed), head `5448ff3`. It holds `feature/cv-pipeline` plus U1 as of `a795fd1` (mid round 3) and U2 as of `ac0cd41` (before its redesign), and two new commits: `64d79b2` (`app/api/lib/cv-pipeline/live.ts` with its tests: the adapter over `chat()`, failure classification, pack and config loading, `checkDraft`, builders, `renderPdf` and `inspectPdf`) and `5448ff3` (`scripts/cv-eval-pipeline.ts` and `scripts/cv-eval-set.ts`). Its `secrets` and `.env` are symlinks to the main checkout, excluded through `.git/info/exclude`. This branch is a scratch integration: move the two commits onto `feature/cv-pipeline` after the real U1 and U2 merges, and expect to adapt `live.ts` to the redesigned checker.
- **How it was run** (in that worktree): `CLI_PROVIDERS_ENABLED=true` with the five `CV_PIPELINE_*_MODELS` settings set to `cli/claude/sonnet`, then `npx tsx scripts/cv-eval-pipeline.ts --name trial-sonnet --only support-specialist`. Output is under that worktree's `tmp/eval/trial-sonnet/`, outside git.
- **Result.** `ready`: two-page CV, one-page letter, no check errors, seven warnings. 123 seconds for five model calls (plan, write, review, revise, verify). 98.6k prompt and 18.7k completion tokens; API-equivalent cost about $0.58, paid by the subscription. The plan step alone takes half the prompt tokens (49.9k), so it is the first place to cut.
- **What worked.** The plan listed nine honest gaps and none of them appeared in the documents. No finished example was close, so the nearest one was shown for craft only and that was said in the reviewer notes. JD terms were used only where the facts support them.

Weaknesses seen on the rendered pages, read against the reference example. This is the parent's own read, so evidence and not proof; it is the starting list for quality round 1:

1. **Order of roles.** For a support job the most relevant role prints at the bottom of page 1, because experience is in date order. The owner's non-tech examples split experience into a relevant section and an additional one. The `customer-support` role kind has no such split; add it, or let the plan choose it.
2. **Top third.** The summary's second sentence is a fragment and the summary says little. The reference summary carries a point of view in three lines.
3. **Name.** It prints in capitals, as the master CV stores it, in the heading and in the letter's signature. The reference uses ordinary capitalisation.
4. **Em dashes from copied text.** Three warnings come from master-CV text that is copied, not written (the education line and one project title). Fix in `assemble.ts` (build the education line from its fields; replace the dash in copied text), not by editing the owner's file.
5. **Single-word last lines.** Four on page 1. Needs either a tightening pass that knows the line width or writer guidance on bullet length.
6. **Links.** The contact line prints a portfolio link whose label only suits engineering roles. The role kind should decide which links print.
7. **Letter.** Accurate and plain, but it opens with a description of an old job, not with something that happened, and it is thinner than the reference. The closing word and the signature differ from the reference.
8. **An absolute passed the check** ("zero ..." in one bullet and in the letter). Confirm it traces to a source fact that says so; if it does not, that is a checker gap to plant in the error tests.


## Side lane: security scans and CI hardening (owner, 2026-12-31)

Runs next to the pipeline on its own branches from `main`; nothing from it goes into `feature/cv-pipeline` except by merging `main`. The pipeline keeps priority. Source of the pattern: the `gasCity` repo's scan setup (read-only reference), rebuilt here without Docker.

Order and state:

1. ccc PR #97: scans and self-test, `security` workflow, hardened `ci.yml`, Dependabot, `AGENTS.md`. Branch `ci/security-scans`, worktree `~/coding/worktrees/CCC/security-scans`. On GitHub the PR is still at `e5a6f2c` (`check` and all six `scan (...)` jobs green there). **State at pause:** the fix worker closed all seven review items locally at `e3bff84`, not pushed: zizmor `--strict-collection`; Trivy with development dependencies (so `cross-spawn` and `js-yaml` were upgraded in the lockfile, no override, no ignore); the gitleaks exception narrowed to one rule and one empty placeholder value; Semgrep with no file-size limit; any symlink in an exported path fails; `update-tools.sh` changes both pin files or neither; a malformed scanner report fails. Each has a self-test case that failed before its fix (worker's report). Next: parent reruns the checks, pushes, answers the three CodeRabbit threads, one Astra recheck on the fix diff, merge. Declined: the Windows `npm.cmd` point on `tests/eslint-config.test.ts` (P3; the repo runs on macOS and Linux only, and `shell: true` was itself a Semgrep finding). Exceptions so far: one, the gitleaks allowlist entry for a placeholder in `.env.example` (verified false positive, no value present). No real secret found in history. Two things to tell the owner: a local untracked, unignored symlink now fails the local scan; gitleaks' default stoplist can skip a few random-looking values. The `review-pr` frontier lead failed to return a review (noted, not retried). Required check names for step 3: `check`, `scan (shellcheck)`, `scan (gitleaks)`, `scan (trivy)`, `scan (semgrep)`, `scan (zizmor)`, `scan (selftest)`.
2. ccc PR #96 (dependency upgrade): **merged** to `main`. Trivy reported 9 distinct HIGH advisories before it and 0 after. It supersedes #83 (left open for the owner to close): Next 16.5.3, OpenTelemetry on the patched 0.223 line, `ws` 8.23.4, the unused `html-to-text` removed.
3. ccc ruleset "Protect main" (id 16900270): required checks (CI `check` plus every scan job, strict), admin bypass removed, Dependabot security updates on. One-time owner authorization; the hard stop on settings applies again afterwards. Before and after JSON go in a PR. Proof: a throwaway PR that fails a scan must be refused. State: waiting for 1.
4. Merged `main` into `feature/cv-pipeline` and addressed the scanner findings. Local checks green.
5. Frontend scans and remediation: draft #67 green, pending independent review. No repository settings changed.

Rules for this lane: fix findings, never tune a scanner to pass; an ignore entry only for a verified false positive with the reason beside it; a real secret in history is reported for rotation, not printed, allowlisted or rewritten; `review-pr --full` on each PR.

## Next

1. Merge U1 to U3, build U4 (assembly, step runner, orchestrator), run the first end-to-end application.
2. Quality rounds (at most three): read rendered pages, find the commonest weakness, fix its cause, repeat.
3. Writer matrix for the blind comparison: Opus at low and high effort, Sonnet, the Codex subscription candidate deferred (U1 stop rule), one OpenRouter alternative if credit allows. Recommend the cheapest that holds the bar.
4. Blind comparison old vs new by a different model family, both orders; owner folder with neutral names, answer key and form.
5. Wire `TAILOR_PIPELINE=v2` into the tailor route, the inbox worker and the frontend.
6. Stretch: application queue API and local worker.
7. Docs: `STRATEGY.md`, API docs, arch walkthrough, `.env.example`, final report.

## Decisions

| # | Decision | Why |
|---|---|---|
| 1 | Employer, title, dates, contact, links and education are copied from the master CV by id; the model never writes them | Removes a whole class of unsupported claims without a check |
| 2 | Every written line cites fact ids; code traces numbers, years and named terms to the cited facts | Owner requirement; makes "facts fixed, wording free" checkable |
| 3 | Titles print as the master CV has them, even where a finished example words them differently | Examples are never a fact source; differences are listed for the owner to confirm |
| 4 | Private wiring (which fact file belongs to which project, client names, extra banned patterns, reference example) lives in an optional `pack.json` inside the pack | Keeps employer and client names out of public config |
| 5 | Role kinds describe what leads and what shrinks in words, not by employer name | Same reason; the planner maps the words to roles |
| 6 | Over the page limit: drop the lowest-priority bullet and re-render; never touch type, margins or spacing | Owner requirement; deterministic and auditable |
| 7 | A leftover single-word line is a warning, not a blocker; a page overflow, any untraced claim or an unresolved reviewer problem marks `needs_review` | Orphans are cosmetic; the rest are not |
| 8 | Claude runs through the official `claude` binary, not through Pi | Anthropic's published terms limit subscription logins to its own apps; Pi's own subscription list has no Claude plan |
| 9 | OpenAI models run through Pi's `openai-codex` provider | OpenAI's guidance allows ChatGPT-plan sign-in for open-source and local personal projects; `codex` itself is not installed here |
| 10 | One Codex account per model chain; no account switching on a usage limit | Owner instruction |
| 11 | CLI providers need `CLI_PROVIDERS_ENABLED=true` and are refused on production-like deploys | Subscription logins are for the owner's machine only |
| 12 | Without LibreOffice the result is `needs_review` with `layout_unverified` | Never pass a layout nobody looked at |
| 13 | The reference application's job posting was fetched from the public job board because it was not saved with the example | Needed as test JD number one |
| 14 | Baseline uses today's default (`strict`) for in-field JDs and `flexible` for the three out-of-field ones, giving the old version its better mode | Fair comparison |
| 15 | No direct Codex CLI adapter. `cli/codex/...` is refused with a message pointing at `cli/pi/openai-codex/<model>` | `codex` is not installed here, so its isolation could not be tested, and `--sandbox read-only` still lets the model read files. Pi with tools off was tested live |
| 16 | Evidence rules for the code check: a CV line is supported only by the facts it cites; a skills-list fact does not support a tool inside a job or project bullet; a letter sentence may use the JD and supplied research only when it addresses the company ("you", "your") or names it and has no "I" or "my"; every other letter sentence is the candidate's and needs cited facts | Review found that JD terms and skill facts could back claims about the candidate's own work |
| 17 | Every quoted phrase in an avoid section of the pack is banned, single words included | The voice guide's banned words are mostly single words; the first version dropped them |
| 18 | Check patterns in `config/cv/*.json` are validated at load (no nested open-ended repeats, no backreferences) and pack text only ever becomes an escaped literal | Bounds matching time without a new dependency |
| 19 | The orphan check keeps the "could the first word have fitted on the line above" rule; the plan's "last line of a block" wording was corrected | Poppler merges several paragraphs into one block |
| 21 | The orchestrator keeps a revision only if it fails no more checks than the first draft, and after the one revision reports any reviewer problem whose quoted words are still in the draft: as an error for overclaims, avoid-list hits and CV/letter mismatches, as a warning for the rest (`CV_PIPELINE_BLOCKING_REVIEW_KINDS`) | "Never quietly pass it", without a second review call |
| 22 | A CV over its page limit loses its lowest-priority bullets (the writer sets priority 1 to 5; ties go to the bullet furthest down the page), never a section's last bullet, and never a bullet whose removal makes a check fail. A letter over one page gets one model call to shorten it, and only the letter is taken from that answer | Cuts words weakest first without touching type or spacing, and cannot change a CV that already passed |
| 23 | A failed review or revision step returns the draft as `needs_review`; a failed plan or write step fails the request (422 for unusable output, 503 when no model was available) | A draft nobody reviewed is not `ready`; with no draft there is nothing to return |
| 24 | The craft-only fallback example is named in `CV_PIPELINE_CRAFT_EXAMPLE` (empty by default) | Keeps the reference application's name out of code defaults |
| 25 | The `.docx` reader inflates only `word/document.xml`, against a size limit, and no longer verifies the rest of the archive | It only ever reads the owner's own example files and files this pipeline built. Verifying every entry was the source of two review findings and defends against an input that cannot arrive |
| 26 | Printed text may not contain square brackets or braces at all | Fact ids and placeholders are the only realistic source; a rule with no exceptions cannot be slipped by nesting |
| 27 | A Pi provider must be on the allowlist and have an OAuth login in Pi's own credential file, and must not be a custom provider with a key. On this machine that leaves `openai-codex`; the second Codex account is set up in Pi as a key-based custom provider, so the product refuses it | The adversarial review showed an allowlisted name alone could run on a paid key. A login type is the only subscription proof Pi exposes |
| 28 | A CLI failure counts as a usage limit or a login problem only from the tool's reported HTTP status, or from a short message of the tool's own that is matched in full by a configured pattern and does not occur in the prompt. Anything else is a plain failure | Two rounds of review showed that searching error text lets echoed prompt text steer the model chain |
| 29 | Killing a timed-out CLI is best effort: the process group plus two snapshots of its descendants. A process that leaves the group unseen survives; this is documented | macOS has no containment primitive to use here, and the CLIs are the owner's own tools running with tools off |
| 30 | CLI providers are also refused when a CI or hosting marker is set (`CI`, `VERCEL`, `RAILWAY_*` and others), whatever `NODE_ENV` says | "Owner's machine only" should not depend on a deploy naming itself production |
| 31 | The CLI binary is resolved once per call to its real path, used for both the login check and the model call. Replacing the file itself between the two is not defended | Closes a swapped symlink; an attacker who can write the owner's binaries already has the machine |
| 32 | The `.docx` reader may hold what one 16 KiB input block inflates to (about 16 MiB at worst) past its text limit before it stops | The reader only sees the owner's own files and this pipeline's output (decision 25); a streaming rewrite is not worth it |
| 20 | The security lane's dependency upgrade keeps OpenTelemetry on the patched 0.223 line and removes the unused `html-to-text`, where PR #83 jumped to 0.301 with `legacy-peer-deps` | Clears the same advisories with a smaller change and no peer-dependency override |

## Findings

- Today's schema (`references/json-curator/master-cv.schema.json`) rejects both local master CV files: the top-level `version` key, and in the pack copy a `note` key on one named project. With either file the current tailor fails closed ("Master CV configuration is invalid"). The baseline script strips those two keys so the old pipeline can run; the schema gets `version` and `note` in the pipeline work.
- Both local master CV files are world-readable (mode 644), which the path loader refuses. The baseline passes the content through `MASTER_CV_JSON` instead.
- The local `.env` sets `TAILOR_REASONING_EFFORT=max`. With the configured model through OpenRouter that returns an empty answer after about 130 seconds, and the tailor reports 503. The same call at `high` answers in about a minute. The baseline ran at `high`.

## Open questions for the owner

Collected here as they come up; none of them blocks the build.

- Does production's `MASTER_CV_JSON` carry the `version` key? If it does, production tailoring is failing with a 503 today.
- Your local `.env` has `TAILOR_REASONING_EFFORT=max`, which makes today's tailor fail on the configured model (see Findings). Set it to `high` unless you chose `max` on purpose.
- Which client names must never print? `pack.json` in the pack has an empty `clientNames` list. The fact files say the NL-to-SQL client is under an NDA but do not name it, so the check cannot catch the name. Add the names there (the file is outside git).
- The local provider accepts Claude only. Remove any `cli/pi`, `cli/cursor` or `cli/codex` entries before using it. The direct API integrations are unchanged.

## Review log

| What | Reviewer | Findings | Fixed |
|---|---|---|---|
| U1 `cli` provider, `6e9f409..f8311a6` | Astra (`reviewer`), fresh context | 2 P0, 3 P1, 2 P2. Blocked | all 7 addressed in `f8311a6..9fb3328` |
| U1 fixes, `f8311a6..9fb3328` | Astra recheck, plus Astra adversarial pass | Recheck: 5 of 7 fixed, 2 partly; 4 new P1, 1 P2. Adversarial: 2 P0 (Pi could run on a paid provider; passthrough could hand credentials to the CLI), 8 P1. Blocked | redesign running (new gaps in the same contracts, so no second patch round) |
| U2 pack loader and checks, `6e9f409..edb0f06` | Astra (`reviewer`), fresh context | 1 P0, 7 P1, 2 P2. Blocked | fix worker running |
| U3 documents and rendering, `6e9f409..58b72fa` | Astra (`reviewer`), fresh context | 4 P1, 3 P2. Blocked | fixed in `58b72fa..552c30f`; one P2 (orphan rule) declined, plan wording corrected instead |
| U3 fixes, `58b72fa..552c30f` | Astra recheck | 4 findings still open (hand-written archive and XML readers, layout reader, printable guard) | redesign running, see In progress |
| U3 redesign, `552c30f..c4f5453` | Astra (`reviewer`), fresh context | Earlier four: three closed, one superseded. New: 1 P0 (size limit bypass through colliding entry names), 3 P1 (CRC pass memory, invalid URLs accepted, long list numbers and nested brackets), 2 P2. Blocked | fix worker running; P0 and first P1 removed by decision 25 |
| U3 round 2, `c4f5453..233445e` | Astra recheck | All six closed. Residual: 1 P1 (output of one input block buffered past the limit), 1 P2 (an alias entry name could replace the document part) | P2 fixed in `aeffc82`; P1 accepted and documented (decision 32). Merged |
| U1 redesign, `6e9f409..d18e2ea` | Astra review of the whole unit, plus Astra adversarial pass | Review: 4 P1, 3 P2. Adversarial: 1 P0 (Pi trusts a provider name, not a login), 6 P1, 1 P2; the two earlier P0s confirmed closed. Blocked | round 3 done at `ce44c2a` (worker's report: all addressed); recheck not run yet |
| U2 fixes, `edb0f06..4bfd870` | Astra recheck, plus Astra adversarial pass | Recheck: 4 of 10 closed, 6 partly; 8 P1 remaining or new. Adversarial: 13 false passes (several P0). Blocked | redesign done at `9a1637b` (new gaps in the same contract, so no patch round); review of the redesign not run yet |
| U1 `d18e2ea..ce44c2a` | Astra recheck and adversarial | Combined 1 P0 (relative HOME can change Pi credential location), 2 P1 (stale retry error from an earlier Pi run, wrapped prompt echo on all tools) | All 3 addressed in `2155eb2` by dropping Pi and Cursor and handling wrapped echoes |
| U2 `ac0cd41..9a1637b` | Astra review and adversarial | Combined 1 P0 (exact dotted-I client name), 5 P1 (monthly savings colon label, C++ vs C# role masks, semicolon followed by explicit ban, company Nine masks nine million, coordinated no outages or data loss), 1 P2 (fact ID range joined by dash) | All 7 reproduced and fixed in `ce4dc54`; none deferred to semantic verify |
| PR #97 `e5a6f2c..e3bff84` | Astra recheck and whole-PR privacy pass | All seven fixes verified, no new issues | Merged at `db042c9` |
| PR #97 security scans | `review-pr --full`: Astra adversarial, CodeRabbit (local pass and on GitHub), frontier lead | Adversarial: 4 P2, 1 P3. CodeRabbit: 1 major, 3 minor (two repeat a P2). Frontier lead: failed to return a review, not retried | 7 items fixed locally at `e3bff84`, not pushed; recheck not run yet; declined: 1 P3 (see side lane, step 1) |
| Frontend #38 `f91b29ce` and #40 `6355d3b` (Claude Sonnet authorship recorded in PR bodies) | Astra, static review against frontend `8df8132` | #38: 2 P2, service and active-step matching can pass incorrect CI. #40: 1 P2, plugin ID alone cannot detect registration forced open. No current root-test discovery regression shown. | All 3 fixed; also reproduced and fixed nested test discovery. Both branches updated with `8df8132`, pushed, all four CodeRabbit replies verified and threads resolved. Lint, typecheck, build and GitHub CI green on both. #38: 226 unit tests, 2 Postgres 16 integration tests, migration replay and drift check passed. #40: 227 tests passed. Opus review of new fixes pending before merge. |
| PR #96 dependency upgrade | `review-pr --full`: Astra adversarial, CodeRabbit, frontier lead | Adversarial: 2 P3 (test strength). CodeRabbit: 1 question. Frontier: 3 findings, none P0 or P1 | all fixed in the branch; CI green on the final head; merged |
| PR #103 `9016dad..667cb86` | Astra recheck of the fix diff | 3 P0, 5 P1, 1 P2 | all fixed by invariant in round 3, with the CLI role-tag hole |
| PR #103 `667cb86..e1d71ce` and the merge of `main` | Astra, adversarial check | 2 P1, 4 P2 | all six fixed at `4c5c957`, each test seen failing first; not rechecked again |
| Frontend #68, #70, #69 (as #73) | `review-pr`, Astra lead; CodeRabbit ran on #68, rate-limited on the others | #68: 2 P2 and 5 P3, plus 2 CodeRabbit minor. #70: none. #69: 2 P3 | Docs index, matcher and test findings fixed; Cursor workflow findings declined (see In progress); #69's two fixed in #73 |
| `unit/u5-repair` `54f4ef3..360e8e7` | Astra, review with adversarial pass | 1 P0, 4 P1, 3 P2 | all eight fixed at `2f95295`; recheck pending on the Codex reset |
| `unit/u5-repair` recheck, then `2f95295..dc3d825` | Astra | recheck 2 P1, 1 P2; second pass 1 P1, 2 P2, 1 P3 | all fixed by `a2f5189`; the last fixes are covered by the PR review |
| `unit/u5-blind`, and its recheck | Astra | 1 P0, 4 P1, 4 P2; recheck 1 P1, 3 P2 | all fixed by `1bd9b6b`; the last fixes are covered by the PR review |
| PR #109 | `review-pr --full` (Opus lead, Astra adversarial, CodeRabbit CLI), then an Astra recheck of the fix diff | 2 reviewers found the same P1; 8 P2 and 4 P3 besides; CodeRabbit's 3 were questions, answered by the code; recheck 1 P2, 1 P3 | all fixed; the recheck's P2 is a one-line change with its own test, not reviewed again |

## API spend

Cap: $25. Spent so far: about $0.10 (OpenRouter: baseline runs and probes). OpenRouter credit left: $1.19.

## Open PRs from the finish-line plan

- Brought in: #84, #85.
- #83 superseded by merged #96. See Shift results for the current queue and review blockers.
