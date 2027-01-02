# File Layout

Canonical project tree for the CV Tailoring API. The tree is the source of truth for module locations; if a file is missing, create it at the path shown here.

```text
/root/
├── app/                          # Next.js App Router
│   ├── layout.tsx                # Root layout (metadata only, no UI)
│   ├── page.tsx                  # Returns notFound() — API-only, no frontend
│   ├── not-found.tsx             # 404 page
│   └── api/
│       ├── hello/route.ts        # Liveness GET /api/hello
│       ├── ready/route.ts        # Readiness GET /api/ready (auth + master CV + Redis env)
│       ├── tailor-cv/route.ts    # POST /api/tailor-cv — main CV generation endpoint
│       └── lib/                  # All business logic lives here
│           ├── llm.ts            # Multi-provider LLM client
│           ├── cli-provider.ts   # `cli` provider: Claude Code on the owner's machine (CLI_PROVIDERS_ENABLED; refused on hosted and CI)
│           ├── cli-tools.ts      # Per-tool argv and stdout reading for the `cli` provider
│           ├── cli-process.ts    # Spawn one CLI without a shell; gone on timeout or abort
│           ├── cv-pipeline/      # Multi-step CV pipeline (not yet on a public route)
│           │   ├── types.ts      # Shared contracts: Pack, Fact, Plan, Draft, Issue, result
│           │   ├── pack.ts       # loadPack — private pack (CV_PACK_DIR) to citable facts
│           │   ├── role-kinds.ts # loadRoleKinds — config/cv/role-kinds/*.json
│           │   ├── check-config.ts # loadCheckConfig — config/cv/*.json word lists and patterns
│           │   ├── text-signals.ts # Numbers, years, hedges and terms read from text
│           │   ├── check.ts      # checkDraft — code check of a draft against its cited facts
│           │   ├── prompts.ts    # Prompt builders: plan, write, review, revise, verify, repair
│           │   ├── parse.ts      # Model answer to validated Plan, Draft, review, verify, repair
│           │   ├── step-runner.ts # One model step over a chain of models + telemetry rows
│           │   ├── pipeline.ts   # runCvPipeline — the orchestrator
│           │   ├── repair.ts     # repairOnce — one line-level repair after verify
│           │   ├── live.ts       # createLivePipelineDeps — pack, chat(), check, builders, renderer
│           │   ├── assemble.ts   # Draft + pack to PrintableCv / PrintableLetter
│           │   ├── printable.ts  # Printable types and the printable-text rule
│           │   ├── letter-forms.ts # Closed forms for the letter's greeting and closing
│           │   ├── cv-docx.ts / letter-docx.ts # Printable to .docx
│           │   ├── docx-text.ts  # .docx to plain text (examples, built documents)
│           │   ├── strict-xml.ts # Strict XML reading for docx-text and render
│           │   └── render.ts     # .docx to PDF (LibreOffice) + page inspection (poppler)
│           ├── curator-prompt.ts # JSON curator prompt (Langfuse cv-curator-json + fallback)
│           ├── curation-mode.ts  # strict|flexible curation policy
│           ├── master-cv.ts      # MASTER_CV_JSON / MASTER_CV_PATH loader
│           ├── cv-schema.ts      # Ajv draft-2020-12 validation + size limits
│           ├── json-docx-builder.ts # Mechanical JSON → .docx (BUILDER_VERSION)
│           ├── tailor-auth.ts    # Bearer shared-secret gate
│           ├── readiness.ts      # Config-only readiness checks for GET /api/ready
│           ├── smoke-helpers.ts  # Smoke artifact redaction, parity catalog, nested paths
│           ├── smoke-runner.ts   # verifySmokePipeline — health → tailor → artifacts
│           ├── tracers/          # Unified LangSmith + Langfuse tracing adapters
│           │   ├── tracer.ts     # TracePayload + Tracer interface
│           │   ├── langsmith.ts  # LangSmith adapter
│           │   ├── langfuse.ts   # Langfuse adapter (+ initLangFuse export)
│           │   └── index.ts      # recordLangSmithTrace / recordLangfuseTrace
│           ├── langfuse-otel.ts  # OTEL bootstrap (lazy)
│           ├── markdown-docx.ts  # Legacy markdown → .docx (not tailor hot path)
│           ├── redis.ts          # Shared Upstash Redis client singleton
│           ├── gmail-config.ts   # Gmail OAuth/API env getters
│           ├── gmail-oauth.ts    # Authorize URL, PKCE, callback, token exchange/refresh
│           ├── gmail-list.ts     # Recruiter-label resolve + messages.list
│           ├── gmail-http.ts     # Injected-fetch Gmail JSON GET/POST + shared JSON/MIME helpers
│           ├── gmail-message.ts  # messages.get + reply headers
│           ├── gmail-drafts.ts   # RFC2822 MIME + drafts.create / thread reuse
│           ├── gmail-body.ts     # Gmail payload → JD (text/plain, else local HTML-to-text)
│           ├── inbox-config.ts   # Inbox Redis prefix / claim+processed TTLs / scan backoff
│           ├── inbox-processed-store.ts # SET NX message claim, thread claim, token-owned processed mark
│           ├── inbox-redis-scripts.mjs  # Lua scripts shared with the local Upstash mock
│           ├── inbox-tailor.ts   # tailorLabeledMessage — claim+extract then runTailorCore
│           ├── inbox-scan.ts     # list → tailor → one thread draft → processed (inbox:scan job)
│           ├── tailor-pipeline.ts # HTTP adapter (Bearer + rate-limit) + runTailorCore (no Bearer/rate-limit)
│           ├── tailor-cv-deps.ts # Mockable pipeline dep bag
│           ├── rate-limit.ts     # Dual IP + secret-hash rate limiter
│           ├── tailor-cv-validation.ts  # Request body validation
│           ├── errors.ts             # RateLimitError / ServiceError
│           ├── request-id.ts         # X-Request-Id resolve/generate for tailor + inbox errors
│           ├── eval-parse.ts         # extractStructuredJson (untrusted LLM text)
│           ├── eval-defaults.ts      # Historical eval default CSV/model constants
│           ├── eval-model-validation.ts
│           ├── eval-schema.ts     # Historical eval types/prompts (markdown-era)
│           ├── eval-extract.ts    # JD metadata extraction (legacy eval helpers)
│           ├── eval-format.ts     # 8-part format compliance checker
│           └── eval-cv-helpers.ts # parseEvalModels / artifact payload helpers
├── config/cv/                    # Public code-check config: characters, banned phrases, absolutes, qualifiers, known tools, conditional topics
│   └── role-kinds/               # One JSON file per role kind (sections, page and word targets)
├── knowledge-base/
│   └── test-jds/                 # Raw recruiter JD fixtures (smoke default)
├── references/json-curator/      # Port refs: schema, sample, resume_builder.js, curator prompt
├── lib/
│   ├── env.ts                    # Env var parsing and model getters
│   └── providers.ts              # Provider type + KNOWN_PROVIDERS leaf registry
├── scripts/
│   ├── create-langfuse-prompts.ts  # Publish cv-curator-json (production) from the fallback text
│   ├── cv-eval-set.ts             # Shared by the CV eval scripts: eval set, flags, stop signals
│   ├── cv-eval-baseline.ts        # Manual: single-call tailor on the private eval set → tmp/eval/
│   ├── cv-eval-pipeline.ts        # Manual: CV pipeline on the private eval set → tmp/eval/<name>/
│   ├── cv-eval-blind.ts           # Manual: blind comparison of two eval runs
│   ├── e2e-tailor-cv.ts           # npm run smoke — live API + artifacts
│   ├── gmail-auth.ts              # npm run gmail:auth — mint GMAIL_REFRESH_TOKEN
│   ├── gmail-list.ts              # npm run gmail:list — labeled message ids
│   ├── inbox-scan.ts              # npm run inbox:scan — draft replies + mark processed
│   ├── regen-docx.ts              # npm run regen-docx — mechanical rebuild
│   ├── security/                  # npm run security / security:selftest — scans, pinned tools (docs/test/security-scans.md)
│   ├── seed-eval-results.ts       # Seed historical eval-results artifacts
│   └── verify-rate-limit.ts       # Live Upstash rate-limit check
├── dev/                          # Local Upstash/DeepSeek mocks + inbox Gmail fixtures
│   ├── up.sh / start-mocks.mjs   # npm run dev:local (mocks + API :3001)
│   ├── load-env-file.mjs         # Selected env file for mocks and Next, shell wins
│   ├── local-service-urls.mjs    # Loopback guard for Upstash and DeepSeek client URLs
│   ├── mock-request.mjs          # Mock HTTP handlers survive a disconnected client
│   ├── upstash-rest-mock.mjs     # REST + pipeline + sliding-window EVAL
│   ├── deepseek-mock.mjs         # OpenAI-compatible curator JSON
│   ├── gmail-fetch-fixture.ts    # Injected HTTPS Gmail fetch (no live Gmail)
│   └── inbox-scan-local.ts       # npm run inbox:scan:local
├── tests/
│   ├── e2e/api.e2e.ts                     # Playwright API checks (Bearer / bypass)
│   ├── curator-prompt.test.ts             # Curator prompt contract
│   ├── cv-pipeline/*.test.ts              # One file per cv-pipeline module (invented pack in tests/fixtures/cv-pack/)
│   ├── cli-provider.test.ts / cli-process.test.ts / cli-tools.test.ts # `cli` provider against a stand-in CLI
│   ├── cv-eval-*.test.ts                  # CV eval scripts, run as child processes with no provider key
│   ├── json-docx-builder.test.ts          # Builder + regen CLI
│   ├── smoke-helpers.test.ts              # Artifact redaction
│   ├── master-cv.test.ts / cv-schema.test.ts
│   ├── tailor-auth.test.ts
│   ├── readiness.test.ts                  # GET /api/ready config checks + Railway healthcheck
│   ├── tailor-pipeline.test.ts            # HTTP adapter + runTailorCore
│   ├── inbox-tailor.test.ts               # Labeled-message in-process entry
│   ├── inbox-scan.test.ts                 # Scan: draft/reuse/processed/skip
│   ├── inbox-scan-railway.test.ts         # API toml is not a cron; scan toml is
│   ├── gmail-drafts.test.ts               # MIME + draft create vs reuse
│   ├── route.test.ts                      # Tailor route (mocked curator)
│   ├── markdown-docx.test.ts              # Legacy markdown→docx
│   └── …                                  # LLM, rate-limit, env, etc.
├── eval-results/                 # Eval output artifacts per JD×model
├── docs/
│   ├── arch/
│   │   ├── APP_WALKTHROUGH.md            # Start-to-finish flow with file/function refs
│   │   └── …
│   ├── struan-8-part-cv-framework.md     # Reference for CV output structure
│   └── plan/llm-eval-pipeline/           # Active eval pipeline plan
├── instrumentation.ts           # Next.js register (nodejs-only gate)
├── instrumentation.node.ts      # ensureSecureStartup (R5d) + preloadMasterCv
├── eslint.config.mjs            # ESLint 9 flat config; eslint-config-next 16 native ESM
├── next.config.mjs              # Next.js config (OTEL external packages)
├── .github/workflows/ci.yml     # PR/main: npm ci, lint, test, build (no smoke/e2e)
├── railway.toml                 # Railway API service (always-on npm start)
├── railway.inbox-scan.toml      # Railway cron service: npm run inbox:scan at 05:00 UTC
├── .coderabbit.yaml             # CodeRabbit review config
├── .env.example                 # Environment variable template
├── package.json                 # Dependencies
├── tsconfig.json                # TypeScript config (Next build; excludes tests/)
└── tsconfig.test.json           # tsc for tests/ + app/lib/scripts (`npm run typecheck:tests`)
```
