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

State on 2026-12-31, evening:

- **U1 to U3 are written, reviewed once and being fixed.** Each got a fresh Astra review (see Review log); all three were blocked. Fix workers are running, one per unit, in worktrees under `~/coding/worktrees/CCC/` on these branches (local only, not pushed):
  - `unit/u1-cli-provider` (from `f8311a6`), worktree `u1`
  - `unit/u2-fact-checks` (from `edb0f06`), worktree `u2`
  - `unit/u3-docx-render` (from `58b72fa`), worktree `u3`
  Each worker keeps `tmp/u<N>-fix-notes.md` in its worktree. The findings and the reviewed diffs are in the main checkout under `tmp/review/` (gitignored). The older `pi-subagents/U*` branches hold the pre-fix commits and can be deleted once the unit branches merge.
- **After the fixes:** one Astra recheck per unit on the fix diff only, plus one adversarial pass for U1 and U2 (security boundary and fact checks). Reviewers cannot read git ranges: give them a diff file and a detached worktree, as in `tmp/review/`. Then merge the three unit branches into `feature/cv-pipeline`, run lint, tests and build there, and start U4.
- **Baseline is done.** All seven JDs ran through today's pipeline (`scripts/cv-eval-baseline.ts`, configured model, reasoning effort `high`); documents are under `tmp/eval/baseline/<case>/`, outside git. Cost about $0.09.
- The private eval set (seven JDs, baseline mode per JD, examples to withhold) is at `<pack>/eval-set.json`.
- Not started: prompts, role-kind configs, the private pack manifest, U4 (parent session).

Notes for the merge and for U4, from the U2 worker's first report (some change with the fixes; read `tmp/u2-fix-notes.md`):

- Loaders are async and throw `ServiceError`; `loadPack(dir, { extractDocxText })` needs the extractor from U3. `loadRoleKinds()` throws until `config/cv/role-kinds/` has files.
- Fact ids are 0-based (`e0.s0.b0`); project scope is `project:e0.s0`. Guide files are not citable unless also listed under `docs` in the manifest.
- Before wiring U4: run `loadPack` on the real pack and read the avoid list and the generated banned rules. After the fixes every quoted phrase in an avoid section is banned, single words included, so expect to tune the pack's wording, not the code.

## Side lane: security scans and CI hardening (owner, 2026-12-31)

Runs next to the pipeline on its own branches from `main`; nothing from it goes into `feature/cv-pipeline` except by merging `main`. The pipeline keeps priority. Source of the pattern: the `gasCity` repo's scan setup (read-only reference), rebuilt here without Docker.

Order and state:

1. ccc PR: scans and self-test, `security` workflow, hardened `ci.yml`, Dependabot, `AGENTS.md`. Branch `ci/security-scans`, worktree `~/coding/worktrees/CCC/security-scans`. State: worker running. One gitleaks finding in history, a placeholder in `.env.example` (verified false positive, to be allowlisted narrowly); no real secret found.
2. ccc PR #96 (`chore/deps-high-advisories`, worktree `~/coding/worktrees/CCC/deps-upgrade`): dependency upgrade. Trivy reported 9 distinct HIGH advisories on `main` and 0 on this branch; lint, tests and build pass locally. It supersedes #83: Next 16.5.3, OpenTelemetry on the patched 0.223 line (no `legacy-peer-deps`, Langfuse unchanged), `ws` 8.23.4, and the unused `html-to-text` removed. State: PR open, `review-pr --full` running (output under `~/.local/state/pi-reviews/deps-upgrade-pr96-*`). It merges before PR 1 so the Trivy job can be green. Done in the session because the background route for it was refused.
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
| 16 | Evidence rules for the code check: a CV line is supported only by the facts it cites; a skills-list fact does not support a tool inside a job or project bullet; in the letter, a sentence with "I" or "my" is supported only by cited facts, and other sentences may also use the JD and supplied research | Review found that JD terms and skill facts could back claims about the candidate's own work |
| 17 | Every quoted phrase in an avoid section of the pack is banned, single words included | The voice guide's banned words are mostly single words; the first version dropped them |
| 18 | Check patterns in `config/cv/*.json` are validated at load (no nested open-ended repeats, no backreferences) and pack text only ever becomes an escaped literal | Bounds matching time without a new dependency |
| 19 | The orphan check keeps the "could the first word have fitted on the line above" rule; the plan's "last line of a block" wording was corrected | Poppler merges several paragraphs into one block |
| 20 | The security lane's dependency upgrade keeps OpenTelemetry on the patched 0.223 line and removes the unused `html-to-text`, where PR #83 jumped to 0.301 with `legacy-peer-deps` | Clears the same advisories with a smaller change and no peer-dependency override |

## Findings

- Today's schema (`references/json-curator/master-cv.schema.json`) rejects both local master CV files: the top-level `version` key, and in the pack copy a `note` key on one named project. With either file the current tailor fails closed ("Master CV configuration is invalid"). The baseline script strips those two keys so the old pipeline can run; the schema gets `version` and `note` in the pipeline work.
- Both local master CV files are world-readable (mode 644), which the path loader refuses. The baseline passes the content through `MASTER_CV_JSON` instead.
- The local `.env` sets `TAILOR_REASONING_EFFORT=max`. With the configured model through OpenRouter that returns an empty answer after about 130 seconds, and the tailor reports 503. The same call at `high` answers in about a minute. The baseline ran at `high`.

## Open questions for the owner

Collected here as they come up; none of them blocks the build.

- Does production's `MASTER_CV_JSON` carry the `version` key? If it does, production tailoring is failing with a 503 today.
- Your local `.env` has `TAILOR_REASONING_EFFORT=max`, which makes today's tailor fail on the configured model (see Findings). Set it to `high` unless you chose `max` on purpose.
- OpenAI models run through Pi's `openai-codex` provider (decisions 9 and 15). OpenAI's published guidance allows ChatGPT-plan sign-in for local personal projects but does not name Pi. If you would rather not rely on that reading, remove the `cli/pi/openai-codex/...` entries from the model chains; nothing else depends on them.

## Review log

| What | Reviewer | Findings | Fixed |
|---|---|---|---|
| U1 `cli` provider, `6e9f409..f8311a6` | Astra (`reviewer`), fresh context | 2 P0, 3 P1, 2 P2. Blocked | fix worker running |
| U2 pack loader and checks, `6e9f409..edb0f06` | Astra (`reviewer`), fresh context | 1 P0, 7 P1, 2 P2. Blocked | fix worker running |
| U3 documents and rendering, `6e9f409..58b72fa` | Astra (`reviewer`), fresh context | 4 P1, 3 P2. Blocked | fix worker running; one P2 (orphan rule) declined, plan wording corrected instead |
| PR #96 dependency upgrade | `review-pr --full`: Astra adversarial, CodeRabbit, frontier lead | Adversarial: 2 P3 (test strength). CodeRabbit: 1 question (Edge build of the instrumentation file). Frontier: still running | both P3 fixed locally (`26aa437`); CodeRabbit question checked: build and dev server are clean |

## API spend

Cap: $25. Spent so far: about $0.10 (OpenRouter: baseline runs and probes). OpenRouter credit left: $1.19.

## Open PRs from the finish-line plan

- Brought in: #84, #85.
- #83 (Next 16 and OpenTelemetry upgrade): now in scope for the security lane if Trivy needs it (owner, 2026-12-31).
- Left for the owner: #86 (docs drift), #91 (CE workflow), #92 and #93 (tests), plus #94 (tests, opened after the plan).
