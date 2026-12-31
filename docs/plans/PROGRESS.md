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

- U1 `cli` provider, U2 pack and checks, U3 documents and rendering: parallel workers in git worktrees.
- Baseline: today's pipeline on the seven test JDs, output under `tmp/eval/baseline/`.
- Prompts, role-kind configs and the private pack manifest: parent session.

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

## Open questions for the owner

Collected here as they come up; none of them blocks the build.

## Open PRs from the finish-line plan

- Brought in: #84, #85.
- Left for the owner: #83 (Next 16 and OpenTelemetry upgrade), #86 (docs drift), #91 (CE workflow), #92 and #93 (tests), plus #94 (tests, opened after the plan).
