# AGENTS.md

Canonical instructions for AI coding agents working in this repository. Pi loads this file together with `~/.pi/agent/AGENTS.md`. Where they differ, this file wins.

## Project

- Name: CCC (Career Command Center)
- Purpose: Personal in-field job-search tool. `POST /api/tailor-cv` curates a JD-specific CV. The product adds recruiter reply text on the strict path (M8.1) and an inbox worker in this process that scans a Gmail label and creates a reply draft with the CV attached. No product UI in this repo; the paste-a-JD page and job board live in the companion repo `mikkel250/ccc-frontend` (`~/coding/ccc-frontend`).
- Primary stack: Node.js 22, TypeScript 5, Next.js 16 (App Router, API + inbox worker, no product UI), npm; SQLite planned post-MVP (stateless tailor today), Upstash Redis for rate limiting and processed Gmail message ids.
- Both repos are public.

## Operating mode: autonomous

The owner hands over a goal and is away until the final report. One session takes it from plan to merged pull requests without check-ins.

- **Work until the goal is met.** Plan it, build it, verify it and report once at the end. Don't end a turn on a progress note, to announce the next step, or to wait for "proceed".
- **Decide and continue.** When several reasonable options exist, pick the simplest one that meets the goal, record it in the Decisions table of [`docs/plans/PROGRESS.md`](docs/plans/PROGRESS.md), and keep going. This covers architecture, data model, product and content choices too. If the owner might disagree, also list it for the final report. For questions about a third-party library, API or public spec, read its current official docs or search the web.
- **Fix failures.** A failed check tells you what to fix. Diagnose it, fix it and rerun. After two failed approaches to the same problem, get one bounded read-only opinion from the review model (see Models) and continue with it.
- **Blocked on one part? Finish everything else first.** Put what the owner must do or decide under "Open questions for the owner" in `PROGRESS.md` and in the final report. Stop only when nothing is left that doesn't depend on a hard stop.
- **Own the whole goal, and nothing else.** Don't refactor unrelated areas, and don't get pulled into dependency upgrades or old open PRs the goal doesn't need. List those for the owner.
- **Keep `PROGRESS.md` current** (done, in progress, next, decisions, open questions, review log, API spend) and commit it with the work. It is how a restarted or compacted session picks up.
- **Starting or restarting.** Read `PROGRESS.md` and the plan it links, then check `git status`, `git worktree list`, `git branch -a` and the open PRs before doing anything. Continue from what exists: merge or finish work left in worktrees and unit branches, and don't redo finished work. If `PROGRESS.md` and the repo disagree, the repo is right; correct the file.
- **These older rules don't apply to an owner-assigned goal:** the halt when `docs/plans/README.md` shows no active milestone, the stale-plan question, "stop and escalate" on ambiguity, and the same rules in `ccc-frontend/AGENTS.md`. The plan the owner's goal produced is the active work, whatever the board says. Update the board to point at it.

## Hard stops

Only these are off-limits or need the owner. Finish everything else, then report them once.

1. **Repository settings and hosting.** The session merges its own PRs (see Git and pull requests), but never pushes to `main` directly, never merges with `--admin` or any other bypass, and never changes repository settings, rulesets or branch protection. Don't set up hosting, deploy anywhere or expose the local app to the internet; that is the owner's decision and a new cost.
2. **Outbound actions.** Never send email or submit a job application. Don't run the inbox worker against the owner's real mailbox unless the goal asks for it.
3. **Spending.** API spending for a goal stays within the cap the owner set for it (current goal: $25 in total, tracked in `PROGRESS.md`). At the cap, continue on subscriptions or invented responses. No paid plans, overage, new providers, new API keys or paid dependencies. No `*-fast` models or other premium speed modes.
4. **Subscription logins.** They are for the owner's own machine: never on a hosted service, in CI or behind anything another person can reach. Use the Codex accounts as configured and never switch accounts to get around a usage limit. Check that a CLI is on its subscription login before a batch; a stray API key in the environment can switch it to paid usage.
5. **Private data.** See Privacy below. Nothing private reaches git, a PR, a log, a trace or a prompt sent to a new provider.
6. **The owner's things.** The Dropbox career folder is read-only. Don't delete the owner's branches, stashes or files you didn't create, and don't touch credentials beyond using the logins already set up.
7. **Tests and checks.** Never weaken, skip or delete a test, lint rule or check to get green. Fix the cause.

## Privacy

- `secrets/` (the CV pack, master CV and examples), `.env`, every generated CV or letter, and every client name stay out of git, PR text, issues, logs, traces, test fixtures, plan files and `PROGRESS.md`.
- Tests and committed fixtures use invented people and invented job descriptions.
- Generated documents and eval output go under `tmp/` (gitignored).
- **Before every push,** read the outgoing diff (`git diff origin/<branch>..HEAD`, or the whole branch on first push) for pack content, real employer or client names and generated text. If any is there, rewrite the commits before pushing.
- Briefs to subagents may point at private paths, but don't paste private text into a brief that isn't needed for the task. Reviewers of code diffs don't need the pack.

## Git and pull requests

`main` is PR-only at the remote. Locally:

- Never write files or run a git write operation (`commit`, `push`, `merge`, `rebase`) while checked out on `main`. Run `git branch --show-current` before any git write. If it prints `main`, create a feature branch first without asking.
- Work on short-lived branches from up-to-date `main`. Commit in small steps and push often (`git push -u origin HEAD`). Prefer one PR per coherent change that works on its own, so reviews stay small and `main` keeps moving. Use an integration branch (now `feature/cv-pipeline`) only for work that makes sense only together, and merge it as soon as it is ready instead of holding it for the end of the goal.
- Parallel units are built in worktrees on their own branches, one writer per worktree. The session merges a unit into its parent branch itself once its tests pass and its review is done (see Reviews). Remove a worktree and its branch when its unit is merged.
- **Merge your own PRs** (owner, December 31, 2026), in both repos, once they're ready. Then update from `main` and carry on with the goal. A merge is not a reason to end the turn or report. A PR is ready when:
  - lint, tests and build pass locally on the final head, and every GitHub check on that head has finished without a failure;
  - every `scan (...)` job on the final head has passed;
  - its review is done per Reviews (docs-only PRs skip review): every valid P0 to P2 finding fixed or declined with a recorded reason, the recheck passed if one was needed, and every CodeRabbit thread on the final head answered;
  - the privacy check on the whole PR diff is clean;
  - the PR body says what changed and how it was verified.
- **How to merge.** `main` has no rule requiring an up-to-date branch, so check it yourself: `git fetch origin`, then `git merge-base --is-ancestor origin/main <reviewed head SHA>`. If that fails, merge `origin/main` into the branch, rerun the checks, and rerun the review only if resolving a conflict changed behavior. Then `gh pr merge <N> --merge --match-head-commit <reviewed head SHA>`. Afterwards confirm CI passes on `main`; if the merge broke it, open a revert PR and merge it the same way.
- **Nothing is deployed** (owner, December 31, 2026). Railway is not connected and its plan is cancelled; the app runs on the owner's machine, so a merge to `main` changes nothing live. Keep the `railway*.toml` files and the hosted code paths working and tested for later, but don't treat hosted runs as a constraint on local defaults.
- **PRs the session didn't open** (the older Cursor automation and Dependabot PRs): merge one only if the goal needs it and it meets the same readiness bar. List the rest for the owner. Don't delete branches another session or the owner may be using.
- Preserve uncommitted work you didn't make. Commit it separately with an accurate message, or leave it alone.

## Models and routing

Owner's choice for this repo (December 31, 2026): **Fable runs the session and does the development work,** mostly through subagents. The limits on Fable in the global file don't apply here.

- **Session:** Fable (`pi-claude-cli/claude-fable-5-2`) at Medium, raised to High for hard diagnosis, design and subtle code. Never Max. Fable plans and designs the work itself; it doesn't hand planning to another model.
- **Who writes code:** subagents by default, so the session's context stays small for decisions, integration and checks. Well-specified, separable units go to a `worker` through `adaptive:engineering`. Code where the design is still open or a subtle bug would be costly (prompts, orchestration, security boundaries, fact checks) goes to a fresh `worker` on Fable (`pi-claude-cli/claude-fable-5-2:high`). Write in the session only when that is simpler than a brief: small edits, glue, merge fixes, or a change that depends on context a subagent would have to rebuild. Searching and log reading go to `adaptive:scout`. Each brief states the outcome, acceptance criteria, scope, the contracts it must not change, the checks to run and what to return. The session reads every unit's diff and runs the tests itself before merging it.
- **Review model:** Astra, the `review` model in the session prompt. Fable never reviews its own work as the required review, and Fable or Opus don't count as a different family. If Astra is rate-limited on the configured account, don't switch accounts: use a fresh-context Opus reviewer at `xhigh`, mark the Astra pass as pending in `PROGRESS.md`, and run it after the reset.
- **Host work stays on the Claude and Codex subscriptions.** No Cursor, OpenRouter or API-key models for development, review or subagents. (The product's own model chains are separate: they come from env config and the plan.)
- **Quota.** Check `claude -p '/usage'` before launching several workers or an eval batch. The product's `cli/claude` eval runs draw on the same subscription as the session, so size batches to the decision they inform. Near the five-hour limit, launch nothing new, keep `PROGRESS.md` current and let running work finish; the session resumes after the reset. Never move work to a paid route.
- **The finished tool must not depend on Fable.** Product defaults use models the owner can run every day.

## Reviews

- **Each unit, before it merges into the integration branch:** one fresh `reviewer` agent on the review model, given the requirements, the unit's exact diff and the test results, not the author's reasoning. Units on a security boundary (CLI and provider adapters, auth, queues, redaction and logging of private text, the fact checks) also get one `adversarial-reviewer` pass on the same model.
- **Each PR to `main` that changes code, scripts or configuration:** `~/.pi/agent/bin/review-pr <PR> --author-family claude --skip grok --background` from the checkout, and keep working. Add `--full` when it touches a security boundary or the fact checks, or brings in an integration branch; add `--adversarial` to any other PR where a failure would have material consequences (private data exposed, unwanted email or spending, data loss). The Astra pass must complete before such a PR merges; if it is pending on quota, work on something else until the reset. CodeRabbit reviews PRs on this repo; if it hasn't, comment `@coderabbitai review`.
- **Triage.** Verify each finding against the code. Fix every valid P0 to P2 in the same branch (CodeRabbit critical→P0, major→P1, minor→P2, trivial→P3); fix a P3 if it takes a few lines, otherwise list it in the PR. Decline only for a concrete reason and record it. After P0 or P1 fixes, run one recheck on the fix diff only. If a recheck finds new gaps in the same contract, rethink the design instead of patching again. A reviewer that failed is noted, not retried in a loop.
- **Log** each review in `PROGRESS.md`: what was reviewed, by which model, findings by severity, how many fixed.
- **Product output is reviewed separately** from code: generated documents are judged by a different model family that doesn't know which version is which, and the owner makes the final call. Treat your own read of them as evidence, not proof.

## Security scans

`npm run security` runs what the `scan (...)` jobs run. Details, pinned tools and the list of exceptions are in [`docs/test/security-scans.md`](docs/test/security-scans.md).

- **Fix what a scanner finds.** Add an ignore or allowlist entry only for a false positive you have verified, as narrow as the tool allows, with the reason and date written next to it and a row in that doc.
- **Never remove a scanner, lower a coverage floor or raise a severity threshold to pass.**
- **A real secret found in git history** is not printed, allowlisted or rewritten away. Report its rule id, file, commit and kind of credential to the owner for rotation.
- **Scanner output is public in CI.** Don't paste a matched secret or code line into a commit, PR, issue or doc.

## Verification and final report

- Verify with real checks before claiming something works: `npm run lint`, `npm test`, `npm run build`, and an end-to-end run of the changed path. Say which of proposed, implemented, tested and deployed applies.
- Final report, one page, written with the `ce-noslop` skill: what works, how to run it, results with failures included, cost and time, decisions the owner might disagree with, what isn't done, and each PR merged, and exactly what the owner needs to do next (local setup, variables to set, things to check).

## Communication

- Be concise. Prefer bullets over paragraphs.
- Don't narrate what you're about to do or recap what you just did. Lead with findings and artifacts.
- While a goal is running, write to the owner only when something finishes, breaks or needs them.

## Working Rules

- Read existing code and docs before changing behavior.
- Preserve existing conventions and prefer local patterns over new abstractions.
- Update docs when behavior, architecture, or test strategy changes (`STRATEGY.md`, `docs/api/`, `docs/arch/`, `docs/test/`, `.env.example`).
- Follow the Coding Practices below.
- Follow TDD for new behavior and bug fixes (see Testing Philosophy).

## Context Discipline

Plans live in `docs/plans/` as date-prefixed kebab-case files (`YYYY-MM-DD-NNN-<type>-<name>-plan.md`). Stable architecture lives in `docs/arch/README.md`. Learnings live in `docs/solutions/`. Don't generate or guess today's date; run `date +%Y-%m-%d`.

| When | Read (in order) | Purpose |
|------|-----------------|---------|
| Session start or restart | `docs/plans/PROGRESS.md`, then the plan it links | Where the current goal stands |
| Choosing other work | `docs/plans/README.md` (board), `STRATEGY.md` | Build order, product thesis |
| Before coding or changing architecture | `docs/arch/README.md` | Stack, decisions, invariants |
| When debugging past decisions or incidents | `docs/solutions/` | Prior learnings and gotchas |
| When researching before planning | `docs/brainstorms/` | Prior exploration and design decisions |

- Read only what you need; don't load the whole tree.
- The code and committed artifacts override conversation history. Put facts that must survive in the plan, `PROGRESS.md` or the repo, not in chat.
- When a goal changes something `STRATEGY.md` rules out, the owner's goal wins; update `STRATEGY.md` and the board in the same branch.
- `todos/` is a closed receipt book: trust YAML `status:`, never select work by globbing filenames. Review leftovers live in `docs/residual-review-findings/`.
- When verified work corrects a wrong belief about how something behaves, record it with `ce-compound` (`mode:non-interactive`) under `docs/solutions/`.

### Drain (board iterator, operator-started only)

Not part of an autonomous goal. It runs only when the owner starts it, and its halts apply only inside it.

1. **Kickoff.** Run Drain only when the operator starts it. `/lfg` remains the per-item pipeline; Drain iterates README `lfg` rows. Do not rename todo files or rewrite historical plan bodies.
2. **Composite pick.** Re-read `docs/plans/README.md` and open PRs. Next job is the first `lfg` row in board order that does not already have an open **drain PR**: (1) Active named leftovers top-to-bottom, (2) milestones table non-done top-to-bottom, (3) backlog bullets. Skip `operator`, `parked`, `awaiting-merge`. Ignore any `/lfg` next-work handoff. `/lfg` DONE returns control to Drain; it is not session halt. Never glob the newest `implementation-ready` plan file.
3. **Join key.** A drain PR names its row in the body as `Drain-row: <id>` (e.g. `Drain-row: #38`) and should use branch `lfg/<row-slug>`. Skip `lfg` rows that already have an open PR with that key. Unrelated open PRs are not drain PRs.
4. **Target.** Invoke **full** `/lfg` with the explicit target taken from that row. Drain does not pre-run `/ce-plan`. A `needs plan` `lfg` row is pickable only if it already names a bounded problem, a `STRATEGY.md` or this-README pointer, and a success bar (Unblocks). Otherwise leave it `operator` or `parked`. Internal-ambiguity halt still applies (architecture, auth, billing, data model): stop that row, leave it `lfg`, do not skip to a later row. Operator unsticks by re-laning. That halt is AGENTS / `/ce-work`, not inner `/ce-plan` Q&A.
5. **Babysit-clean, not DONE.** After `/lfg` returns, inspect babysit `{status, residuals}` (or reconstruct with `gh`). CodeRabbit-clean means CI clean, mergeability certain, merge state CLEAN, and no actionable babysit backlog. Never treat `/lfg` DONE as clean. Prefer the same agent follows `/lfg` then resumes Drain. If the bounded babysit retry cannot reach clean: leave the row `lfg`, halt, do not start the next row. Late CodeRabbit comments after DONE are operator merge-time, not Drain.
6. **Own-row `awaiting-merge`.** On **that item's PR branch**, never on `main`: set only that row to `awaiting-merge`, commit that README edit, push, then run `ce-babysit-pr` (pipeline) once more before starting the next row.
7. **Next row.** Never write on `main`. Check out the default branch, then a **new** feature branch for the next `/lfg`. Do not append to the previous item's PR.
8. **Halt success.** When composite pick finds no `lfg` row, stop and report remaining `operator`, `parked`, and `awaiting-merge` rows. An empty `lfg` set is success — do not invent work.

## Commands

```bash
# Install dependencies
npm install

# Run development server
npm run dev

# Run tests
npm test

# Lint
npm run lint

# Build
npm run build

# Security scans (once: brew install gitleaks trivy semgrep zizmor shellcheck)
npm run security              # all five scanners
npm run security -- semgrep   # one: shellcheck | gitleaks | trivy | semgrep | zizmor
npm run security:selftest     # prove each scanner and coverage floor fails when it should
```

## Coding Practices

### Config-driven routing, code-driven integration

- **Model strings are namespaced.** Every model identifier uses the form `provider/model` (e.g. `openrouter/openai/gpt-4o`, `anthropic/sonnet`, `deepseek/deepseek-v4-pro`). The first `/`-delimited segment is the provider. No bare aliases — `sonnet` without a provider prefix is invalid.
- **Adding a new model or provider must not require a code change in routing logic.** Provider detection reduces to splitting the model string on `/` and looking up the first segment in a provider registry. That registry is configuration (env vars), not a chain of `if` statements.
- **Provider-specific call shapes (message formatting, auth, API structure) live in the provider's integration function** behind a stable `dispatchProvider` interface. That `switch` is fine — it dispatches behavior, not routing decisions.
- **Every tunable parameter must originate from an environment variable.** This includes: default models per provider, API base URLs, max tokens, temperature, OpenRouter service tier, and model resolution cache TTLs. Per-function hardcoded fallbacks (e.g. `"gpt-4o-mini"` inside `callOpenAI`) are prohibited — each function receives its model from the caller, which resolves it from `process.env`.

### Testing Philosophy

**TDD is the default.** For new behavior and bug fixes: write a failing test first, then the minimum implementation to pass, then refactor. Do not write production code for a behavior that has no failing test yet.

**Plan-driven work:** AGENTS.md is the single source of truth for TDD policy. All execution prompts (`/ce-work`, and Pi-custom `/ce-work-tiered` when used) defer to this document for testing discipline. The TDD rules in this section are the always-on authority.

**Red → Green → Refactor.**
1. **Red** — add or extend a test that expresses the desired behavior; run it and confirm it fails for the right reason.
2. **Green** — implement the minimum to make that test pass; do not expand scope while red.
3. **Refactor** — clean up structure and duplication while keeping the suite green.

**Never ship green without having seen red.** If a test was written after the implementation, temporarily break the assertion (or the code) and re-run to confirm it would catch the regression.

**Exceptions (document why in the PR/plan when used):** thin route/wiring glue that only composes already-tested units; time-boxed spikes (backfill tests before merge); pure docs/config with no runtime behavior. Exceptions are rare — when in doubt, write the test.

**Test behavior, not prose.** Tests assert what the code does — inputs, outputs, side effects, error paths. Do not write tests that assert documentation content, heading names, or the presence of strings in markdown files. Those tests are fragile (fail on reorganization), slow to maintain, and catch no real bugs.

**Cross-file contracts are the exception.** The only legitimate doc-touching test is one that enforces a cross-file invariant with a real runtime consequence — e.g. the documented `TAILOR_MODEL` default must match `.env.example` because a mismatch would silently misconfigure production. Write one targeted assertion for the invariant, not a suite of prose checks.

**Tests should survive refactoring.** If renaming a markdown heading or restructuring a doc file breaks a test, the test was testing the wrong thing. Ask: "would this failure indicate a real bug?" If not, delete the test.

**Don't test the framework or language.** No tests for `typeof x === "string"`, that a required function exists by name, or that a module can be imported. Trust TypeScript for structural contracts.

**One test file per production module.** `foo.ts` → `tests/foo.test.ts`. Integration tests that span multiple modules live in `tests/` with a name that describes the scenario, not a module (`e2e-tailor-cv.ts`, not `route-plus-llm-plus-docx.test.ts`).

### Senior Engineer Heuristics

**Configuration vs. behavior — classify before coding.** Before adding a conditional, ask: is this configuration or behavior? If configuration — a new model, provider name, threshold, or URL — it belongs in an env var or config object, not an `if` branch. If it is genuinely different behavior (Anthropic's message format vs. OpenAI's), it belongs in code behind an existing interface. Misclassifying configuration as code is the single most common mistake.

**80% overlap means extend, don't copy.** Before adding a function, scan the module and its siblings. If an existing function already does 80% of what you need, extend it with a parameter rather than duplicating it. Duplication is worse than the wrong abstraction — at least the wrong abstraction can be renamed.

**Every literal value is a future outage.** Numbers, strings, URLs, timeouts, TTLs — if it is not a language keyword, it goes in `process.env` with a sensible default. The one exception is test fixtures. Reuse `lib/env.ts` helpers (`getEnvNumber`, `getEnvString`) instead of repeating `parseInt(process.env.X || "5")` across modules.

**New code must look like old code.** Match the existing module's export style (named, not default), error shape (discriminated union `{ ok: true, data } | { ok: false, error: string }`), type naming convention, and file structure. Consistency beats cleverness — a codebase where every module invents its own pattern is unmaintainable regardless of how elegant any single module is.

**Handle errors at exactly one boundary.** Internal functions throw or return discriminated unions. The route handler is the only place that maps errors to HTTP status codes. No `try/catch` in a `lib/` function that returns an HTTP-shaped object.

**External data is `unknown` until validated.** `request.json()`, `process.env`, API responses — type them through a validation function before they touch business logic. Never `as`-cast external data.

**`.env.example` is the canonical env var catalog.** Every new environment variable must appear in `.env.example` with a comment describing its purpose and default. The file is the single source of truth for what the application needs at runtime.

**Read the target module before touching it.** Before writing any function, grep the module's directory for similar function signatures or names. Declare the finding explicitly — "existing function `X` does 80% of this; extending with parameter `Y`" or "no overlap found; creating from scratch" — before writing the first line of code. Skipping this step is how duplication happens.

**Write the type signature first.** A function's signature (parameter types + explicit return type) is its contract with the rest of the system. Write the signature before the body. If the signature cannot be written without `any` or a type assertion, the design is wrong — stop and reconsider the interface, don't paper over it with a cast.

**Internal critic before declaring done.** Before emitting any "implementation complete" signal, run this checklist against every file you touched: (1) Any hardcoded string, number, URL, or timeout that belongs in `process.env`? (2) Any `as SomeType` cast on external data instead of a validation function? (3) Any `try/catch` in a `lib/` function that returns an HTTP-shaped object? (4) Any function that is a near-duplicate of one already in the module? If yes to any, fix first.

## Documentation Map

- `docs/spec/`: product behavior, API contracts, user-facing requirements.
- `docs/test/`: test strategy, regression cases, manual verification notes.
- `docs/arch/`: architecture decisions, code conventions, module boundaries, data flow, infrastructure/runtime dependencies, integration boundaries, and migration design.
- `docs/`: all directories and markdown filenames use kebab-case (matching compound-engineering conventions). `README.md` filenames are the only exception — kept as-is for discoverability.
- `docs/`: prefer keeping individual markdown files; split larger docs into focused kebab-case files and keep `README.md` as the index/overview unless a narrow size-check exception is configured.
- `docs/`: when adding, renaming, splitting, moving, or archiving docs, update the nearest relevant `README.md` index/table of contents in the same change.
- `docs/`: each docs subdirectory `README.md` acts as the local table of contents; list important files, task directories, status, and a one-line purpose for each entry.
- `docs/`: start small with a single focused markdown file; when one domain grows into multiple docs, promote it to `docs/<area>/<domain>/README.md` plus related kebab-case files in that directory.
- `docs/arch/`: code conventions may start as `code-conventions.md`; when they grow across multiple topics, use `docs/arch/conventions/README.md` as the index with supporting kebab-case files.
- `docs/plans/`: compound-engineering plan artifacts. Generated by `/ce-plan`, named `YYYY-MM-DD-<type>-<descriptive-name>-plan.md`. `docs/plans/README.md` is the milestone index / north-star; individual plans are implementation detail. Protected artifacts — never flag for deletion.
- `docs/solutions/`: compound-engineering institutional learnings. Category subdirectories (`performance-issues/`, `database-issues/`, etc.) with kebab-case solution files. Protected artifacts — never flag for deletion.
- `docs/brainstorms/`: compound-engineering brainstorm artifacts. Generated by `/ce-brainstorm`, named with kebab-case topic slug.
- `docs/residual-review-findings/`: deferred review items from CE reviews that were not applied in the same change.
- `docs/archive/`: local historical notes, payload captures, and pre-CE plan folders under `plan/` / `report/`. Ignored by git by default.

## Agent-Specific Entrypoints

- `CLAUDE.md` imports this file with `@AGENTS.md`.
- `CODEX.md` points users to this file.

Keep long-lived instructions here so agent-specific files do not drift.

## Compound Engineering skills

The `/ce-*` skills (`ce-plan`, `ce-work`, `ce-code-review`, `ce-debug`, `ce-compound`, `ce-noslop`) are available in Pi and Cursor under the same names. Use one where it helps. Where a skill says to stop and ask, to wait for approval, or to pick its own model, this file wins: decide and continue, and use the models under Models and routing.

## Review Philosophy

- Optimize for correctness over cleverness
- Flag uncertainty explicitly
- Provide evidence for claims
- Confidence must match actual certainty — do not overstate

### Confidence Level Definitions

- **High:** Code path is deterministic, issue is reproducible, no credible alternative interpretation.
- **Medium:** Issue is likely but an alternative explanation exists, or the traced path has gaps.
- **Low:** Issue is possible but requires assumptions about runtime behavior or external state not visible in the diff.

## Learned User Preferences

- When fixing review findings: verify each against current code; fix only still-valid issues; skip the rest with a brief reason; keep changes minimal and validate.
- On an autonomous goal, decide product and content ambiguity yourself, record the decision and list it for the owner to confirm. Ask only when the owner is present in the session.
- Prefer a large, complete master skills/experience inventory that can be cut for a JD over a sparse master that needs manual re-adds.
- Do not couple product behavior or prompts tightly to one industry; engineers may be first users, but design stays industry-agnostic.
- CV content quality comes first. Page limits (CV two pages, letter one) are met by cutting the weakest words, never by shrinking type, margins or spacing.
- A reviewer model that names specific problems for one revision is wanted (owner, December 31, 2026). A score that gates output is not. The owner's read of the documents is the final call.
- Facts are fixed, wording is free: rephrase, combine and reorder, but never add a number, tool, scope or outcome, and never drop a qualifier.
- When asked to ship fixes to an already-open PR, verify the active branch first (`git branch --show-current`); never write files, commit, or push when on `main`; once branch safety is confirmed, commit and push to the correct PR branch and do not babysit the PR unless asked.
- Set reasoning/thinking effort explicitly for tailoring and smoke runs (especially via OpenRouter) instead of relying on provider defaults.
- Flexible/pivot curation should foreground transferable skills without fabricating experience; tenure claims must not sum overlapping spans or rebrand off-domain years.
- Keep production and tailoring prompts portable across providers; do not tune them to a single model (inference still being evaluated across DeepSeek, Gemini, GPT, etc.).
- For flexible curation success criteria, prefer a holistic human read that the resume is "strong enough" over hard numeric pass/fail thresholds on individual scores.
- Never select a `*-fast` model variant for any session, subagent or product run.

## Learned Workspace Facts

Pointer-first bootstrap (canonical detail lives in linked docs; do not restate stack conventions here):

- Master CV: one complete JSON career record (not parallel industry masters); local SoT is gitignored under `secrets/` — runtime uses `MASTER_CV_JSON` / `MASTER_CV_PATH` (see `.env.example`, `@docs/arch/APP_WALKTHROUGH.md`).
- Curation modes: `strict` (default, linear/in-field Struan) vs `flexible` (transferable-skills pivot path) — `@docs/api/API.md`; product strategy in `STRATEGY.md`.
- `npm run smoke` (manual live-API + artifacts; not part of `npm test` / CI); asserts artifacts, not judge scores; master CV is resolved server-side — `@docs/test/TESTING.md`, `@docs/arch/MODEL_SELECTION.md`, `@docs/arch/APP_WALKTHROUGH.md`
- Tailor v1 is single-pass JSON curation; operators review smoke artifacts — `@docs/test/TESTING.md`, `@docs/arch/APP_WALKTHROUGH.md`. The v2 pipeline (plan, write, code check, review, one revision, render) is specified in `@docs/plans/2026-12-31-001-feat-cv-pipeline-plan.md` and selected with `TAILOR_PIPELINE`.
- MVP auth (`TAILOR_API_KEY` Bearer) and artifacts (curated JSON + `.docx`); flexible responses may include `coverLetter` markdown — `@docs/api/API.md`
- Observability (Langfuse on-path / LangSmith fire-and-forget; redaction + flush bounds): `@docs/solutions/architecture-patterns/dual-tracer-redact-and-flush-timeout.md`
- Cost calibration: DeepSeek via direct API; OpenAI/Google via OpenRouter flex; for tailoring quality prefer best-fit over cost alone — `@docs/arch/MODEL_SELECTION.md`
- Curator/smoke quality depends on adequate `AI_MAX_TOKENS`; undersized limits degrade output even when the model slug is correct.
- Curator output must satisfy `master-cv.schema.json` (`summary: string[]`, `skills[].items` as a comma-separated string); schema failures surface as HTTP 422.
- Local `tmp/` smoke outputs and `.pi-subagents/` artifacts are gitignored — do not commit them.
- `knowledge-base/test-jds/` filenames are fixtures only — do not enforce kebab-case filename lint; smoke derives slugs from basename without requiring kebab-case.
- `docs/plans/README.md` is the milestone board (not a root `ROADMAP.md`). During an owner-assigned goal, `docs/plans/PROGRESS.md` and its plan say what to work on.

<!-- BEGIN COMPOUND PI TOOL MAP -->
## Compound Engineering (Pi compatibility)

This block is added by the pi-compound-engineering package.

Pi extensions used by skills shipped by this package:
- Required for full functionality: `pi-subagents` (by nicobailon) provides the `subagent` tool used by ce-compound, ce-code-review, ce-plan, ce-compound-refresh, and other parallel-agent skills.
- Recommended: `pi-ask-user` (by edlsh) provides the `ask_user` tool; skills fall back to numbered options in chat when it is missing.

Install with:
  pi install npm:pi-subagents
  pi install npm:pi-ask-user
<!-- END COMPOUND PI TOOL MAP -->

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
