---
title: "feat: multi-step CV and cover letter pipeline"
status: in-progress
date: 2026-12-31
---

# CV pipeline: plan, write, check, review, revise, render

Owner request (2026-12-31): replace the single curator call with a short pipeline that writes a CV and cover letter the owner would send with little or no editing, runs on his subscriptions where possible, and can later serve a job-application bot. Quality first, cost second, bot API third.

Progress, decisions and next steps live in [PROGRESS.md](./PROGRESS.md). This file is the design and the contract between modules.

## What changes

| Today | After |
|---|---|
| One `chat()` call that may only cut and reorder master CV bullets | Plan, write, code check, fresh-context review, one revision, render and layout check |
| The model sees only the master CV | It also sees checked fact files, a voice guide, a career story and one or two finished examples |
| No cover letter in strict mode | CV and letter for every role kind; recruiter reply kept for the inbox worker |
| Nobody renders the page | LibreOffice renders a PDF; code checks page count and stray single-word lines |
| API models only | A `cli` provider runs Claude Code, Pi or Cursor on the owner's own machine; API models stay as fallback and for hosted runs |

`STRATEGY.md` ruled out an LLM judge on the path. The owner changed that: a reviewer that names problems for one revision is wanted; a score that gates output is not.

## Privacy rules (both repos are public)

- The pack (`CV_PACK_DIR`, default `secrets/cv-pack/`), every generated document and every client name stay out of git, logs, traces, PR text and test fixtures.
- Tests use the invented pack in `tests/fixtures/cv-pack/` (a fictional person).
- Log only ids, issue codes, counts, timings and model names. `Issue.message`, fact text and draft text are never logged.
- Eval output goes to `tmp/eval/` (gitignored).

## Module map

All new pipeline code lives in `app/api/lib/cv-pipeline/`; tests in `tests/cv-pipeline/<module>.test.ts`. Shared contracts: `app/api/lib/cv-pipeline/types.ts` (already written; do not change a contract without updating every user).

| Module | Exports | Owner unit |
|---|---|---|
| `app/api/lib/cli-provider.ts` | `callCli`, `CliProviderError`, `parseCliModel` (with `cli-tools.ts` for per-tool argv and output parsing and `cli-process.ts` for spawn, limits and kill) | U1 |
| `cv-pipeline/pack.ts` | `loadPack(dir)`, `packFromSources(...)` | U2 |
| `cv-pipeline/text-signals.ts` | number, year, term and qualifier extraction | U2 |
| `cv-pipeline/check.ts` | `checkDraft(draft, plan, pack, ctx): Issue[]` | U2 |
| `cv-pipeline/role-kinds.ts` | `loadRoleKinds(dir)` | U2 |
| `cv-pipeline/docx-text.ts` | `docxToText(buffer)` | U3 |
| `cv-pipeline/cv-docx.ts` | `buildCvDocx(doc)` | U3 |
| `cv-pipeline/letter-docx.ts` | `buildLetterDocx(doc)` | U3 |
| `cv-pipeline/render.ts` | `renderPdf(docx)`, `inspectPdf(pdf)` | U3 |
| `cv-pipeline/prompts.ts` | system and user prompt builders per step | U4 (parent session) |
| `cv-pipeline/assemble.ts` | draft + pack -> printable document, ids stripped | U4 |
| `cv-pipeline/step-runner.ts` | model chain with fallback and telemetry | U4 |
| `cv-pipeline/pipeline.ts` | `runCvPipeline(deps, input)` | U4 |
| `scripts/cv-eval*.ts` | baseline, new runs, planted errors, blind pack | U5 |

## Flow

1. **Pack.** `loadPack` reads `master_cv.json`, the fact files, `career_story.md`, `writing_voice.md`, `examples/` and an optional `pack.json` manifest. Every master bullet, blurb, heading, skill group and education line becomes a `Fact` with an opaque id. Every non-empty line of a fact file becomes a `doc` fact, except lines under headings that match the avoid pattern (`don't say`, `claims to avoid`, `don't copy`), which become `guides.avoid` entries and, for each quoted phrase in them, a `claim` rule in `banned`.
2. **Plan.** Input: JD, role-kind configs, fact index (ids + text), the story guide, example names with the first lines of their JDs. Output: `Plan` JSON.
3. **Write.** Input: plan, only the planned facts, voice guide, avoid list, role-kind config, one or two examples (style reference only). Output: `Draft` JSON with fact ids on every line.
4. **Check in code.** `checkDraft` returns `Issue[]`. No model involved.
5. **Review.** Fresh context, a different model when one is configured. Input: JD, the draft as text, the planned facts, the avoid list. Not the plan. Output: `ReviewProblem[]`, no score.
6. **Revise once.** Input: draft, code issues, reviewer problems, facts, voice. Then step 4 again.
7. **Render.** Build `.docx`, render PDF with LibreOffice, inspect with poppler. Over the page limit: drop the lowest-priority bullet and re-render, up to `CV_PIPELINE_MAX_TRIMS`. Type, margins and spacing never change.
8. **Result.** `ready` when no `error` issue remains; otherwise `needs_review` with the issues. Nothing is passed quietly.

## Rules the code check enforces

For every `DraftLine` (summary, blurb, heading, tech line, bullet, letter paragraph, reply):

| Code | Rule |
|---|---|
| `unknown_fact_id`, `fact_not_in_plan` | Every cited id exists and was in `plan.factIds` |
| `missing_fact_ids` | A line that states anything about the candidate cites at least one fact (letter paragraphs with no numbers and no checked terms may cite none) |
| `fact_scope_mismatch` | A bullet under role X cites only facts scoped to X or `global`; summary, letter and reply may cite any planned fact |
| `number_untraced`, `year_untraced` | Each number or year in the line appears in a cited fact (digits, number words to twelve, dozen, K/M suffixes, percent, currency and common fractions are normalised). Letter and reply may also take numbers from the JD or research |
| `term_untraced` | Each checked term (mid-sentence capitalised word, acronym, token with inner capitals, digits or symbols, or any term from the JD's own checked terms) appears in a cited fact. Letter, reply and headline may also take terms from the JD or research. A small config list of ordinary capitalised words is exempt |
| `qualifier_dropped` | If the cited fact hedges a number (`about`, `~`, `estimated`, `typical`, `under`, `up to`, `more than`, `+`), the line keeps a hedge of the same class next to that number |
| `status_qualifier_missing` | If a cited fact marks the work as a proof of concept, prototype, pilot, demo, staging or beta, the same entry (role, project, or letter) says so at least once |
| `absolute_unsupported` | `zero ...`, `100%`, `never`, `always`, `every`, `all` + noun, `flawless`, `perfect` only when a cited fact contains the same absolute |
| `banned_phrase`, `banned_claim`, `client_name` | Config phrases (em dash, `leveraged`, `spearheaded`, `passionate`, `proven track record`, more in `config/cv/banned-phrases.json`), pack claim rules and manifest client names |
| `conditional_topic` | Topics in `config/cv/conditional-topics.json` appear only when the JD matches (AI coding tools only when the JD asks for AI-assisted development) |
| `first_person_in_bullet` | CV bullets, blurbs and headings do not use `I`, `my`, `me`; the summary and letter may |
| `skill_untraced` | Every skill item appears in the pack's skills or in a planned fact |
| `unknown_role`, `unknown_id`, `structure` | Ids resolve; a role has bullets or projects; required parts exist |

Employer, title, location, dates, contact details, links, education and certifications are never written by the model. `assemble.ts` copies them from the pack by id.

## Models and cost

- Model strings stay namespaced. New provider `cli`: `cli/claude/<model>`, `cli/pi/<pi-provider>/<model>`, `cli/cursor/<model>`.
- The direct Codex CLI is not supported: `cli/codex/...` is refused before anything is spawned (`CliProviderError` kind `config`). OpenAI models run through Pi as `cli/pi/openai-codex/<model>`.
- Per step: `CV_PIPELINE_PLAN_MODELS`, `CV_PIPELINE_WRITE_MODELS`, `CV_PIPELINE_REVIEW_MODELS`, `CV_PIPELINE_REVISE_MODELS` (comma-separated chain; the first that answers wins) and `CV_PIPELINE_<STEP>_EFFORT`. Unset falls back to `TAILOR_MODEL`.
- The step runner moves to the next model on a usage limit, a missing or logged-out CLI, or two failures (timeout or unusable output) on the same model.
- CLI runs are refused unless `CLI_PROVIDERS_ENABLED=true`, and always refused on production-like deploys. Hosted runs use API keys.
- The finished tool must not depend on the top-tier model: the default local chain is Opus or Sonnet through `cli/claude`, chosen by the blind comparison.
- One Codex account only in any chain. The tool never switches accounts to get around a limit.

## Units

### U1: `cli` provider (worker, mid tier)

Verified on this machine on 2026-12-31 (keep these exact flags):

- **Claude Code**: `claude -p --output-format json --model <m> --tools "" --strict-mcp-config --disable-slash-commands --no-session-persistence --setting-sources "" --system-prompt <fixed text>`, add `--effort <level>` when effort is set. Prompt on stdin. Stdout is one JSON object: `type`, `subtype`, `is_error`, `result` (text), `stop_reason`, `usage.input_tokens`, `usage.output_tokens`, `usage.cache_read_input_tokens`, `usage.cache_creation_input_tokens`, `total_cost_usd`, `duration_ms`, `api_error_status`. A failed call can still say `subtype: "success"`, so a reply needs `type: "result"`, `subtype: "success"` and `is_error: false` together, and a non-null `api_error_status` always fails the call, whatever the rest of the object says. Login check: `claude auth status` prints JSON; require exit 0, `loggedIn === true` and `authMethod === "claude.ai"`. Do not use `--bare` (it forces API-key auth).
- **Pi**: `pi -p --no-tools --no-extensions --no-skills --no-prompt-templates --no-context-files --no-mcp --no-session --mode json --model <provider/model> --thinking <effort> --system-prompt <fixed text>`. Prompt on stdin. Stdout is JSONL (pi 1.12 `docs/json.md`), and JSON mode exits 0 even when the model call failed, so the stream decides. One invocation can hold several agent runs (a retry starts a new one); the answer is the last `message_end` event whose `message.role === "assistant"` within the final run, the events after the last `agent_start`: text parts in `message.content[]` (`type: "text"`), `message.usage.{input,output,cacheRead,cacheWrite}`, `message.usage.cost.total`, `message.stopReason`, `message.errorMessage`. Stderr may carry harmless `Warning:` lines.
- **Cursor**: `agent -p --output-format json --model <m> --tools "" --disable-web-search --no-memory --no-subagents --no-plan --system-prompt-override <fixed text>`. Prompt on stdin. Stdout JSON: `type`, `subtype`, `is_error`, `result`, `duration_ms`, `usage.input_tokens`, `usage.output_tokens`. On failure it exits 1 and prints `{"type":"error","message":"..."}`; out-of-usage text contains `out of usage`.
- **Codex**: no direct `codex exec` path. `codex` is not installed here, so its isolation flags could not be verified, and `--sandbox read-only` still lets the model read files, which fails the "tools and file access off" requirement. `cli/codex/...` is refused with kind `config` and a fixed message pointing to `cli/pi/openai-codex/<model>` (verified live with `--no-tools`).

Requirements:

1. Add `cli` to `lib/providers.ts` and a `case 'cli'` in `dispatchProvider`. `parseCliModel("cli/pi/openai-codex/gpt-x")` returns `{ tool: "pi", model: "openai-codex/gpt-x" }`. Unknown tool is an error. Pi runs only on providers listed in `CLI_PI_SUBSCRIPTION_PROVIDERS` (comma-separated, default `openai-codex`): Pi has no login check and uses any provider it holds credentials for, so any other `cli/pi/<provider>/...` is refused with kind `config` before anything is spawned. The message names the setting, not the model string. A listed provider must also prove a subscription login before every call, from Pi's own files under the HOME the child will get: `~/.pi/agent/auth.json` must hold an entry for the provider with `type === "oauth"` (only `type` is read; nothing else from the file is kept, logged or put in an error), and `~/.pi/agent/models.json`, when it exists, must give that provider neither an `apiKey` nor a `baseUrl`. A missing or unparseable `auth.json`, a missing entry, an `api_key` entry, or a `models.json` that cannot be parsed is refused with kind `config` and one fixed message that names the provider and says to sign in with Pi's `/login` on a subscription.
2. The private system prompt and messages travel on stdin only, as `<system>...</system>` followed by the messages. The `--system-prompt` argument is a short fixed sentence from env (`CLI_FIXED_SYSTEM_PROMPT`, with a default) so private text never shows in the process list.
3. Run each call in a fresh empty temp directory (`fs.mkdtemp`), removed afterwards. If it cannot be removed the call fails with kind `failed` and a fixed message that carries neither the path nor the system's error text. Spawn without a shell. The environment is a fixed list of names and nothing else: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_ALL`, `TMPDIR`, `TERM`. There is no passthrough setting, so no credential can reach a CLI and switch a run to paid usage. If the removed `CLI_ENV_PASSTHROUGH` is present in the environment, every call is refused with kind `config`.
4. Binary paths, timeout (`CLI_TIMEOUT_MS`, default 600000), kill grace (`CLI_KILL_GRACE_MS`), output limit (`CLI_MAX_OUTPUT_BYTES`, default 8388608), diagnostic length (`CLI_DIAGNOSTIC_MAX_CHARS`, default 300) and usage-limit patterns (`CLI_USAGE_LIMIT_PATTERNS`, compiled before anything is spawned) come from env. Every pattern is anchored at both ends by the provider and may only repeat with bounds (`{m,n}` or `?`); the defaults match the tools' whole one-line limit messages, such as `You've hit your 5-hour limit · resets 3:20am (Europe/Lisbon)`. On timeout, cancellation or output past the limit: list the CLI's descendants (`ps -A -o pid=,ppid=`, no shell, bounded by `CLI_TREE_SNAPSHOT_TIMEOUT_MS`), send SIGTERM to the CLI's process group, and if the CLI is still alive after the grace period list its descendants a second time and send SIGKILL to the group and to every process in either listing, so a helper in a process group of its own, or one started from the CLI's SIGTERM handler, is killed too. The listing runs `CLI_PS_BIN` (default `/bin/ps`; a relative value is a `config` error) from that absolute path with `PATH=/usr/bin:/bin` and `LC_ALL=C` only, never the server's environment. Containment is best effort without OS support: it holds for the owner's own installed CLIs, which run with tools off; a process that left the group and is in neither listing, or any detached process when the listing itself fails, survives.
5. Guard: throw `CliProviderError` kind `blocked` unless `CLI_PROVIDERS_ENABLED === "true"`, and always when the deploy is production-like (reuse the existing production-like check in `tailor-auth.ts`). Hosted and CI machines are refused as well, with kind `config` and before anything is spawned, when any of `CI`, `GITHUB_ACTIONS`, `VERCEL`, `VERCEL_ENV`, `RAILWAY_ENVIRONMENT`, `RAILWAY_PROJECT_ID`, `RENDER`, `FLY_APP_NAME`, `K_SERVICE`, `AWS_LAMBDA_FUNCTION_NAME`, `DYNO`, `NETLIFY`, `CODESPACES`, or a name listed in `CLI_EXTRA_HOSTED_ENV_MARKERS` (comma-separated; it adds names and cannot remove a built-in one) is set to a non-empty value. The fake-CLI test helper clears these markers for each CLI test and restores them, because this repo's tests run in GitHub Actions.
6. Login check, no cache: for a tool that has one (Claude), run it before every model call, in the same environment and with the same resolved binary as the call that follows (the binary is resolved once per call to its real path with `fs.realpath`, a bare name being looked up on `PATH` first, and that one absolute path is launched both times, so a symlink re-pointed in between changes nothing; replacing the file itself needs write access to the owner's own binaries and is not defended against). A check that does not exit 0 with a recognised subscription login refuses the call with kind `auth`.
7. `CliProviderError.kind`: `usage_limit | timeout | auth | not_installed | blocked | config | bad_output | failed`. Error messages are fixed descriptions plus process facts (exit code or signal, byte counts); they never carry prompt, stdout or stderr text.
   - **Success is a positive, complete predicate.** A reply is returned only when the whole prompt was written to stdin and stdin closed without error, the CLI exited 0 with no signal, stdout and stderr stayed under `CLI_MAX_OUTPUT_BYTES`, and the output is complete by the tool's own shape. Claude and Cursor: one JSON object with `type: "result"`, `subtype: "success"`, `is_error: false` and a non-empty string `result`. Claude's `stop_reason`, when reported, must be `end_turn` or `stop_sequence` (`finishReason: "stop"`) or `max_tokens` (`finishReason: "length"`); any other value is `bad_output`. A Claude object with a non-null `api_error_status` is a failure classified from that status, even with `subtype: "success"`, `is_error: false` and a result. Pi: every line parses as JSON; the last record is `agent_settled` with `aborted: false`; the last `auto_retry_end` in the stream, when there is one, has `success: true`; and within the final agent run (the events from the last `agent_start` on) the last `agent_end` has `willRetry: false` with no work event after it, the last assistant `message_end` has stop reason `stop` (or `length`, reported as `finishReason: "length"`), and the last `turn_end` follows that message, precedes the `agent_end` and carries the same assistant text. A final run without an assistant message is a failure whatever earlier runs produced. No answer is ever taken from an earlier run, turn or message.
   - **Failure classification uses what the provider knows first.** Order: caller abort (`AbortError`), our own timeout (`timeout`), output past the limit (`bad_output`), undelivered prompt (`failed`). After those a failure is `auth` or `usage_limit` from exactly two sources: the HTTP status the tool reported (401 or 403 is `auth`, 429 is `usage_limit`), or a diagnostic. A diagnostic is the tool's own error field when stdout parsed, otherwise stderr as a whole, that after trimming (i) is at most `CLI_DIAGNOSTIC_MAX_CHARS` long, (ii) does not occur inside the prompt that was sent (system or user text, compared case-insensitively with runs of whitespace collapsed), and (iii) is matched in full by a configured pattern. No pattern is ever searched for inside longer text, and none is applied to stdout that failed to parse or to a successful run. What is left is `bad_output` when the CLI exited 0 and `failed` otherwise.
   - **`chat()` waits for the CLI to be gone.** For `cli`, `chat()` awaits `callCli` directly instead of racing it against `LLM_TIMEOUT_MS`, so a cancellation or timeout settles only after the process is dead and the temp directory removed. Other providers are unchanged.
8. Extend `ChatResponse` with optional `costUsd?: number`, `durationMs?: number` and `usage.cachedPromptTokens?: number`. Fill them from the CLI output when present. `durationMs` is the tool's own measurement (Claude's and Cursor's `duration_ms`, kept only when it is a finite, non-negative number); Pi's stream reports no run duration.
9. Anthropic API path: mark the system prompt cacheable (`cache_control: { type: "ephemeral" }` on a system text block) when `ANTHROPIC_PROMPT_CACHE_ENABLED` is true (default true), and read cache token counts into `usage.cachedPromptTokens`.
10. Tests spawn a fake CLI: a small Node script under `tests/fixtures/fake-cli/`, started through a per-test launcher that the binary-path env vars point at and steered by a control file (the CLI's environment is fixed, so it cannot be steered through env). It records its argv, env and cwd to a file and prints canned output per scenario (success, usage limit, bad JSON, hang, non-subscription login, early-closed stdin, oversized output, detached helper). Assert the flags above, the env allowlist, stdin delivery, temp-dir cleanup, timeout kill and every error kind. Code lives in `cli-provider.ts` (public API, guards, classification), `cli-tools.ts` (argv and output parsing) and `cli-process.ts` (spawn, limits, kill), each with its own test file.

### U2: pack, text signals, checks, role kinds (worker, critical tier)

1. `loadPack(dir)` as in Flow step 1. Fact ids: experience `e<i>` with `e<i>.blurb`, `e<i>.b<j>`, subroles `e<i>.s<k>`, `e<i>.s<k>.h` (heading), `e<i>.s<k>.b<j>`; side projects `p<i>.b<j>`; skills `sk<i>`; education `ed<i>`; certifications `ct<i>`; summary `sum<i>`; doc lines `d.<slug>.<n>` where slug comes from the manifest or the file name. Scopes as documented on `FactScope`. Subrole `note` and role `note` fields carry through to `Fact.note`.
2. Optional `pack.json` manifest (all private, all optional): `docs[]` with `{ file, slug, scope }` so a fact file can be tied to one project (its facts take that project's scope) and `supersedes: [factId prefix]` to hide master facts the file replaces; `clientNames[]`; `referenceExample` (the example used for craft when none is close); `bannedClaims[]` (`{ pattern, reason }`); `guides: { voice, story }` file names. Without a manifest: every `*.md` except the two guides is a fact file with `global` scope.
3. `years` derivation: `Sep 2023 - May 2025` -> `2023 – 2025`; same year -> `2023`; `Present` kept. Titles: ` - ` and em dashes become `, `.
4. Examples: each `examples/<name>/` with `cv.docx`, optional `letter.docx`, optional `jd.md`. Text extraction comes from `docx-text.ts` (U3); take it as an injected function `(buffer) => string` so U2 does not depend on U3.
5. `checkDraft` implements the rule table above. Pure function, no I/O, no logging. Config for banned phrases, exempt capitalised words, qualifier classes, absolutes and conditional topics lives in `config/cv/*.json` (paths overridable by env), loaded once by a small loader and passed in.
6. `loadRoleKinds(dir)` validates `config/cv/role-kinds/*.json` against the `RoleKind` type by hand-written validation (no new dependency) and returns them sorted by id. The parent session writes the role-kind files; ship one invented example inside the test fixture.
7. Invented fixture pack `tests/fixtures/cv-pack/`: a fictional person with three roles (one with two named projects), one fact file tied to a project with hedged and proof-of-concept facts, an avoid section with quoted phrases, a manifest with one client name. No real names.
8. Tests must include the owner's planted errors: an invented metric, a dropped `estimated`, a banned claim, a client name, a fact cited under the wrong employer, an unsupported `zero downtime`, a tool from the JD that no fact supports, and a clean draft that returns no issues.

### U3: documents and rendering (worker, mid tier)

1. `docxToText(buffer): string`: paragraphs in order, tabs kept, bullets marked. Use the `jszip` already installed with `docx`; no new dependency.
2. `buildCvDocx(doc: PrintableCv): Promise<Buffer>` and `buildLetterDocx(doc: PrintableLetter): Promise<Buffer>`. Define `PrintableCv` and `PrintableLetter` in `cv-pipeline/printable.ts`:
   - `PrintableCv`: `name`, `headline`, `contactLine`, `links[]` (`label`, `url`), `summary`, `sections[]` in print order, where a section is experience (`roles[]`: `title`, `years`, `blurb?`, `projects[]` of `{ heading, tech?, bullets[] }`, `bullets[]`), side projects (`{ name, linkLabel?, linkUrl?, bullets[] }[]`), skills (`{ category, items }[]` printed `Category: items`), education (`string[]` on one line joined with ` | `) or certifications.
   - `PrintableLetter`: `name`, `contactLine`, `links[]`, `greeting`, `paragraphs[]`, `closing`, `signature`.
3. Look: US Letter, single column, no tables, no text boxes, standard headings (`Experience`, `Skills`, `Education`, `Projects`, `Certifications`), Times New Roman throughout, CV body 10.5 pt or larger, letter body 11 to 12 pt, years right-aligned with a right tab stop on the role line. Match the owner's reference files where present: read the XML of the reference example's `cv.docx` and `letter.docx` under `secrets/cv-pack/examples/` (private, local only; the parent session names the folder in the task brief) for font sizes, spacing, margins, heading style and tab position, and reproduce them. Copy no text from those files into code, tests or comments. Record the measured values as constants read through env getters with defaults.
4. `renderPdf(docx: Buffer, opts?): Promise<{ ok: true; pdf: Buffer } | { ok: false; error: string }>`: LibreOffice headless (`soffice --headless --convert-to pdf`), isolated profile per call (`-env:UserInstallation=file://<tmp>`), temp dir removed afterwards, timeout from env, binary path from env (`SOFFICE_BIN`, default `soffice`). Returns `ok: false` when the binary is missing.
5. `inspectPdf(pdf: Buffer): Promise<{ ok: true; data: PdfInspection } | { ok: false; error: string }>` using poppler (`pdfinfo` for pages, `pdftotext -bbox-layout` for lines). An orphan is the last line of a block of two or more lines that holds one word of at most `CV_ORPHAN_MAX_CHARS` (default 12) characters.
6. Tests: structural tests on the generated `.docx` XML (font, sizes, page size, no tables); render tests that run only when `soffice` and `pdfinfo` are on PATH (skip otherwise) and prove a long invented CV reports 3 pages and a planted single-word last line is reported as an orphan.
7. Leave `json-docx-builder.ts` and the v1 path untouched.

### U4: prompts, assembly, step runner, orchestrator (parent session plus worker)

`runCvPipeline(deps, input): Promise<CvPipelineResult>` with a deps bag in the style of `tailor-cv-deps.ts`. Wired behind `TAILOR_PIPELINE=v1|v2` in `runTailorCore` callers after the blind comparison is won.

### U5: evaluation

Seven JDs (the owner's reference application, a React role, a solutions role, a customer engineer role, an invented support role, a hospitality role, an invented product role). Baseline from today's pipeline, new runs across a writer matrix (Opus at low and high effort, Sonnet, one OpenAI model through the owner's Codex subscription, and one OpenRouter alternative if credit allows), planted-error run, blind pairwise comparison by a different model family in both orders, and a local folder for the owner with neutral names, an answer key and a one-page form.

### U6 (stretch): application queue for a bot

`POST /api/applications`, `GET /api/applications/:id`, Redis queue with idempotency keys, a lease and a daily limit, and a local worker. Not started until quality is proven.
