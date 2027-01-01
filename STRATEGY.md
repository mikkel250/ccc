---
name: CCC
last_updated: 2026-12-31
---

# CCC Strategy

## Target problem

In-demand professionals get more recruiter inbound than they can answer honestly. Each reply needs a JD-specific CV; doing that by hand steals time from the searches they actually chose. Pivot applications do not create this inbound — recruiters write to people they can already place.

## Our approach

Win with one deep, honest career record and a writer that is allowed to write. Facts are fixed and wording is free: the pipeline may rephrase, combine, shorten and reorder for the job, but it never adds a number, tool, scope or outcome, and never drops a qualifier such as "estimated" or "proof of concept". Quality comes from profile depth and from that rule being checked in code, not from a thin ChatGPT paste.

The tailor is a short pipeline, not one call (owner, 2026-12-31): plan, write, check in code, review in a fresh context, revise once, check again, render and check the page. The same backend serves unattended inbound drafts (scan → CV → reply + attach), on-demand JDs from the web UI, and queued applications for the owner's job-application bot. Until `TAILOR_PIPELINE=v2` is wired, the route and the inbox scan still run the single-call `runTailorCore`; only the eval script runs the pipeline.

Each application is a CV and a one-page cover letter. The CV is at most two pages (one for hourly work). Limits are met by cutting the weakest words, never by shrinking type, margins or spacing.

A draft that still fails a check is returned marked `needs_review` with the reasons. Nothing is passed quietly, and nothing marked `needs_review` is submitted by a machine. The owner's read of the documents is the final call.

## Who it's for

**Primary:** In-demand professional (software engineers first; same pattern for anyone with heavy inbound). They're hiring CCC to auto-draft in-field recruiter replies with a tailored CV attached so they can keep attention on jobs they picked.

**Secondary:** The same person pasting a JD (later: a link) in a web UI for a CV right now — sync, same profile, same backend.

## Key metrics

- **Submit bar** — on a pinned set of seven JDs covering at least four kinds of role, would you send this CV and letter with little or no editing? Operator read of the rendered pages, plus a blind old-against-new comparison by a model from a different family.
- **Grounding** — no unsupported claim in any document. Every written line cites the facts behind it, and code traces each number, year and named tool to those facts. Can get worse; that is a fail.
- **Page limits** — every CV and letter within its limit, checked on the rendered PDF.
- **Rewrite rate** — share of inbound drafts sent without a manual CV rewrite. Product analytics later; smoke is the stand-in now.
- **Inference cost** — same submit bar on a cheaper model or lower reasoning effort, one pipeline step at a time. Subscription CLIs on the owner's machine come first, API models are the fallback. Tokens, time and API-equivalent cost are recorded per step.

## Tracks

### Writing quality

Get the pipeline to the submit bar with strong models first, then move one step at a time to a cheaper model and keep the change only if the results hold. A reviewer model that names specific problems for one revision is part of the pipeline. A score that gates output is not.

_Why it serves the approach:_ the backend is only worth sharing across inbox, UI and bot if the documents are ones the owner would send.

### Many kinds of role

The owner applies for engineering, solutions, support, customer success, product and recruiting roles, and sometimes hospitality, operations and field work. Each kind of role is a small config file (what leads, what shrinks, section order, length), so a new kind needs no code change. The plan step decides which career leads for a given JD.

_Why it serves the approach:_ one career record can serve very different jobs only if emphasis is a decision made per job, not baked into the record.

### Career record

Keep one complete private pack as the source: the master CV, checked fact files, the career story, the voice guide and a few finished applications. Facts files win over the master CV on their own topic, and "don't say" lists win over everything. Finished applications teach structure and tone and are never a source of facts.

_Why it serves the approach:_ that depth is the bet against “paste a JD into ChatGPT.”

### Two fronts, one API

Scheduled inbox scan (default ~5am, extra windows if they want faster replies), on-demand sync tailor and the application queue call the same pipeline. Do not fork prompts per surface.

The inbox scan is **library code in this repo** (`app/api/lib/*`). `tailorLabeledMessage` calls `runTailorCore` in-process, not `POST /api/tailor-cv`. The local `npm run inbox:scan` tsx CLI and Railway cron (`railway.inbox-scan.toml`) are the same job. Gmail is the review surface; no product UI in v1. The loop can stay local with **$0 hosting**; the cron service is for unattended runs when the laptop is closed.

_Why it serves the approach:_ inbound is the paid job; the UI is the same engine when they are sitting there.

## Not working on

- An LLM score that gates output. (A reviewer that names problems for one revision is in; see Writing quality.)
- Tuning prompts to one model or one industry
- A vector database, an agent framework or fine-tuning
- Subscription logins anywhere but the owner's machine. Hosted runs use API keys.
- Sending email or submitting applications automatically
- Native LLM batch APIs (Anthropic Message Batches) — deferred cost optimization. When built, submit/poll/retrieve runs on a cron or CLI tick with durable batch-id state, not inside `POST /api/tailor-cv`. A cron-only route is allowed. Not required for inbox tailor or sync tailor today.
- BYOK (we meter usage on our keys)
- Crawling JD URLs (later)
