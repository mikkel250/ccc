# Progress: CV pipeline (started 2026-12-31)

Working notes for the [CV pipeline plan](./2026-12-31-001-feat-cv-pipeline-plan.md), kept current so a new session can pick up. No private text here: no pack content, no generated documents, no client names.

Integration branch: `feature/cv-pipeline` (API repo). Frontend branch: not created yet.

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

State on 2026-12-31, about 23:30. The Claude five-hour limit ran out twice with four Fable workers running at once; the owner reset it. From here: at most one Fable worker at a time, routine fixes on the mid model, reviews on Astra (Codex account, not affected). Everything below is committed on its branch; a resumed session continues from here.

**Unit branches** (local only, not pushed), worktrees under `~/coding/worktrees/CCC/`:

| Unit | Branch, worktree | State |
|---|---|---|
| U1 `cli` provider | `unit/u1-cli-provider`, `u1` | Redesign done at `d18e2ea`. A fresh Astra review and an adversarial pass of the whole unit blocked it again (`tmp/review/u1-redesign-review.md`, `tmp/review/u1-redesign-adversarial.md`): 1 P0, about 8 P1. Round 3 fix worker running on decisions 27 to 31 plus smaller items (notes: `tmp/u1-round3-notes.md` in the worktree). After it: one Astra recheck on the fix diff, then a live check against the real `claude` and `pi` binaries by the parent. If the recheck finds new gaps in classification or in Pi's success rule again, ship `cli/claude` alone and drop Pi and Cursor from this unit |
| U2 pack loader and checks | `unit/u2-fact-checks`, `u2` | All ten findings fixed (`ef90807`), and the last known hole closed by the parent at `4bfd870` (decision 16, as amended). Lint clean, 1279 tests pass. Astra recheck of `edb0f06..4bfd870` and an adversarial pass running. Then merge |
| U3 documents and rendering | merged | **Merged into `feature/cv-pipeline`** at `6341d01` after the round 2 recheck closed all six findings; its two residual points were handled (alias entry names refused in `aeffc82`; the block-buffer bound is documented, decision 32). `assemble.ts` now drops a link the document guard would refuse |

Reviewers cannot read git ranges: give them a diff file and a detached source snapshot, as in `tmp/review/`.

**U4 on `feature/cv-pipeline`** (parent session, each with tests that were checked by breaking the code on purpose):

- Done: role-kind configs (`config/cv/role-kinds/`), step prompts (`prompts.ts`), answer validation (`parse.ts`), step runner with model chain, retries, telemetry and cost estimate (`step-runner.ts`), orchestrator (`pipeline.ts`: plan, write, check, review, one revision, layout fit, `ready` or `needs_review`).
- Also done: `assemble.ts` (draft and pack to printable documents and curated JSON; bare web addresses get `https://`, anything that is not a web address prints as plain text), `.env.example` entries for the `CV_PIPELINE_*` settings, `STRATEGY.md` and the plans board updated.
- Not done, waits for the U1 and U2 merges: the live dependency wiring (chat adapter over `chat()`, failure classification from U1's error kinds, `checkDraft` with its config, builders, `renderPdf` plus `inspectPdf`), the private pack manifest, the first end-to-end run.
- The two invented pipeline JDs moved to `knowledge-base/test-jds/pipeline/`: the legacy eval test expects results for every file directly under `test-jds/`.
- U4 has had no independent review yet. It needs one Astra review, with an adversarial pass (prompts and orchestration decide what reaches a document).

**Baseline is done.** All seven JDs ran through today's pipeline (`scripts/cv-eval-baseline.ts`, configured model, reasoning effort `high`); documents are under `tmp/eval/baseline/<case>/`, outside git. Cost about $0.09. The private eval set (seven JDs, baseline mode per JD, examples to withhold) is at `<pack>/eval-set.json`.

Notes for the merge and for U4, from the U2 worker's first report (some change with the fixes; read `tmp/u2-fix-notes.md`):

- Loaders are async and throw `ServiceError`; `loadPack(dir, { extractDocxText })` needs the extractor from U3. `loadRoleKinds()` throws until `config/cv/role-kinds/` has files.
- Fact ids are 0-based (`e0.s0.b0`); project scope is `project:e0.s0`. Guide files are not citable unless also listed under `docs` in the manifest.
- Before wiring U4: run `loadPack` on the real pack and read the avoid list and the generated banned rules. After the fixes every quoted phrase in an avoid section is banned, single words included, so expect to tune the pack's wording, not the code.

## Side lane: security scans and CI hardening (owner, 2026-12-31)

Runs next to the pipeline on its own branches from `main`; nothing from it goes into `feature/cv-pipeline` except by merging `main`. The pipeline keeps priority. Source of the pattern: the `gasCity` repo's scan setup (read-only reference), rebuilt here without Docker.

Order and state:

1. ccc PR #97: scans and self-test, `security` workflow, hardened `ci.yml`, Dependabot, `AGENTS.md`. Branch `ci/security-scans`, worktree `~/coding/worktrees/CCC/security-scans`. State: open at `e5a6f2c`; lint, tests (1015 pass), build, all five scans and the self-test pass locally, and `check` plus all six `scan (...)` jobs pass on GitHub. `review-pr --full` results are under `~/.local/state/pi-reviews/security-scans-pr97-*`; the frontier lead had not finished when this was written, and CodeRabbit on GitHub was asked with `@coderabbitai review`. The frontier lead of `review-pr` failed (no review JSON after 19 minutes; noted, not retried); the Astra adversarial pass and CodeRabbit completed. A fix worker is running in the worktree (notes: `tmp/pr97-fix-notes.md`) on the items below plus two more: `update-tools.sh` must keep both pin files unchanged when compilation fails (CodeRabbit thread), and the report helper must fail on a report with missing fields. After it: the parent reruns the checks, pushes, answers the three CodeRabbit threads, and runs one Astra recheck on the fix diff. **Fixes to make before merge:** (a) zizmor `--strict-collection`, with an unparseable workflow in the self-test (CodeRabbit, major); (b) Trivy `--include-dev-deps`, with a dev-only vulnerable package in the self-test; this turns up `cross-spawn` 7.0.6 (needs 7.1.1) and `js-yaml` 4.3.2 (needs 4.3.3), which must be upgraded in the lockfile, not ignored; (c) narrow the gitleaks allowlist to the `generic-api-key` rule and the extracted value, with a same-line credential in the self-test; (d) Semgrep `--max-target-bytes 0`; (e) refuse a path with a symlink in any component when building the scan tree. Declined: the Windows `npm.cmd` point on `tests/eslint-config.test.ts` (P3; the repo runs on macOS and Linux only, and `shell: true` was itself a Semgrep finding). Then one recheck on the fix diff. One exception: a gitleaks allowlist entry for a placeholder in `.env.example` (verified false positive). No real secret found in history. Required check names for step 3: `check`, `scan (shellcheck)`, `scan (gitleaks)`, `scan (trivy)`, `scan (semgrep)`, `scan (zizmor)`, `scan (selftest)`.
2. ccc PR #96 (dependency upgrade): **merged** to `main`. Trivy reported 9 distinct HIGH advisories before it and 0 after. It supersedes #83 (left open for the owner to close): Next 16.5.3, OpenTelemetry on the patched 0.223 line, `ws` 8.23.4, the unused `html-to-text` removed.
3. ccc ruleset "Protect main" (id 16900270): required checks (CI `check` plus every scan job, strict), admin bypass removed, Dependabot security updates on. One-time owner authorization; the hard stop on settings applies again afterwards. Before and after JSON go in a PR. Proof: a throwaway PR that fails a scan must be refused. State: waiting for 1.
4. Merge `main` into `feature/cv-pipeline`; fix what the scans find in pipeline code. State: waiting for 1.
5. ccc-frontend: 1 to 3 again (it has no ruleset yet). State: waiting for the ccc PR to settle the design.

Rules for this lane: fix findings, never tune a scanner to pass; an ignore entry only for a verified false positive with the reason beside it; a real secret in history is reported for rotation, not printed, allowlisted or rewritten; `review-pr --full` on each PR.

## Next

1. Merge U1 to U3, build U4 (assembly, step runner, orchestrator), run the first end-to-end application.
2. Quality rounds (at most three): read rendered pages, find the commonest weakness, fix its cause, repeat.
3. Writer matrix for the blind comparison: Opus at low and high effort, Sonnet, one OpenAI model through the Codex subscription, one OpenRouter alternative if credit allows. Recommend the cheapest that holds the bar.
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
- The second Codex account is set up in Pi as a custom provider with a key, so the CV tool cannot tell it is a subscription and refuses it (decision 27). Only the first account (`openai-codex`, signed in through Pi's login) is usable by the tool. Nothing switches accounts either way.
- OpenAI models run through Pi's `openai-codex` provider (decisions 9 and 15). OpenAI's published guidance allows ChatGPT-plan sign-in for local personal projects but does not name Pi. If you would rather not rely on that reading, remove the `cli/pi/openai-codex/...` entries from the model chains; nothing else depends on them.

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
| U1 redesign, `6e9f409..d18e2ea` | Astra review of the whole unit, plus Astra adversarial pass | Review: 4 P1, 3 P2. Adversarial: 1 P0 (Pi trusts a provider name, not a login), 6 P1, 1 P2; the two earlier P0s confirmed closed. Blocked | round 3 worker running (decisions 27 to 31) |
| U2 fixes, `edb0f06..4bfd870` | Astra recheck, plus Astra adversarial pass | running | |
| PR #97 security scans | `review-pr --full`: Astra adversarial, CodeRabbit (local pass and on GitHub), frontier lead | Adversarial: 4 P2, 1 P3. CodeRabbit: 1 major, 3 minor (two repeat a P2). Frontier lead: failed to return a review, not retried | fix worker running on 7 items; declined: 1 P3 (see side lane, step 1) |
| PR #96 dependency upgrade | `review-pr --full`: Astra adversarial, CodeRabbit, frontier lead | Adversarial: 2 P3 (test strength). CodeRabbit: 1 question. Frontier: 3 findings, none P0 or P1 | all fixed in the branch; CI green on the final head; merged |

## API spend

Cap: $25. Spent so far: about $0.10 (OpenRouter: baseline runs and probes). OpenRouter credit left: $1.19.

## Open PRs from the finish-line plan

- Brought in: #84, #85.
- #83 (Next 16 and OpenTelemetry upgrade): now in scope for the security lane if Trivy needs it (owner, 2026-12-31).
- Left for the owner: #86 (docs drift), #91 (CE workflow), #92 and #93 (tests), plus #94 (tests, opened after the plan).
