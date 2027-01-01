/**
 * Runs one model step of the CV pipeline over a chain of models: the first
 * model that returns a usable answer wins. Records one telemetry row per
 * attempt (model, outcome, time, tokens, cost); never prompt or answer text.
 *
 * Moving on: a usage limit or an unavailable tool goes straight to the next
 * model; a timeout, an error or an unusable answer gets
 * `CV_PIPELINE_ATTEMPTS_PER_MODEL` tries on the same model first. A caller's
 * abort stops the step at once.
 */
import { getEnvBoundedInt, getEnvString, type ReasoningEffort } from "../../../../lib/env";
import type { ParseResult } from "./parse";
import type { StepPrompt } from "./prompts";
import type { PipelineStepName, StepTelemetry } from "./types";

export interface StepUsage {
  promptTokens: number;
  completionTokens: number;
  /** Prompt tokens served from the provider's cache; included in `promptTokens`. */
  cachedPromptTokens?: number;
}

/**
 * How an answer ended, in one vocabulary for every provider. `other` is an
 * ending the caller of the provider does not know; only `stop` is a finished
 * answer.
 */
export type StepFinish = "stop" | "length" | "refusal" | "content_filter" | "other";

export interface StepChatResult {
  content: string;
  usage: StepUsage;
  /** Null when the provider did not say how the answer ended. */
  finishReason: StepFinish | null;
  /** Cost reported by the provider itself. */
  costUsd?: number;
}

export interface StepChatOptions {
  model: string;
  effort?: ReasoningEffort;
  maxTokens: number;
  temperature: number;
  signal?: AbortSignal;
  /** Label for logs and traces, e.g. `cv-pipeline:plan`. */
  source: string;
}

export type StepChat = (prompt: StepPrompt, options: StepChatOptions) => Promise<StepChatResult>;

/**
 * Why a model call threw.
 * - `unavailable`: the tool is missing, logged out, blocked or misconfigured.
 * - `aborted`: the caller's signal fired.
 */
export type FailureKind = "usage_limit" | "timeout" | "unavailable" | "aborted" | "error";

export interface StepRunnerDeps {
  chat: StepChat;
  classify: (error: unknown) => FailureKind;
  now: () => number;
}

export interface StepRequest<T> {
  step: PipelineStepName;
  /** Namespaced model strings, tried in order. */
  models: string[];
  effort?: ReasoningEffort;
  prompt: StepPrompt;
  parse: (answer: string) => ParseResult<T>;
  maxTokens: number;
  temperature: number;
  signal?: AbortSignal;
}

export type StepFailureReason = "usage_limit" | "timeout" | "bad_output" | "error" | "aborted";

export type StepResult<T> =
  | { ok: true; data: T; model: string; telemetry: StepTelemetry[] }
  | { ok: false; reason: StepFailureReason; telemetry: StepTelemetry[] };

const MAX_ATTEMPTS_PER_MODEL = 10;

/** Calls per model before the next one is tried. A value that is not a whole number from 1 to 10 throws. */
export function getAttemptsPerModel(): number {
  return getEnvBoundedInt("CV_PIPELINE_ATTEMPTS_PER_MODEL", 2, 1, MAX_ATTEMPTS_PER_MODEL);
}

// ---------------------------------------------------------------------------
// Cost
// ---------------------------------------------------------------------------

/** US dollars per million tokens. */
export interface ModelPrice {
  in: number;
  out: number;
  cachedIn?: number;
}

export type PriceTable = Record<string, ModelPrice>;

const TOKENS_PER_PRICE_UNIT = 1_000_000;

function isPrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Reads `CV_PIPELINE_PRICES`: a JSON object from a piece of a model name to
 * its prices, e.g. `{"claude-sonnet": {"in": 3, "out": 15, "cachedIn": 0.3}}`.
 * Malformed rows are ignored; cost is then reported as 0 for those models.
 */
export function parsePriceTable(raw: string | undefined): PriceTable {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const table: PriceTable = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (value === null || typeof value !== "object") continue;
    const row = new Map<string, unknown>(Object.entries(value));
    const input = row.get("in");
    const output = row.get("out");
    const cached = row.get("cachedIn");
    if (key === "" || !isPrice(input) || !isPrice(output)) continue;
    table[key] = { in: input, out: output, ...(isPrice(cached) ? { cachedIn: cached } : {}) };
  }
  return table;
}

/** API-equivalent cost of one call. The longest table key contained in the model name wins. */
export function estimateCostUsd(model: string, usage: StepUsage, table: PriceTable): number {
  const key = Object.keys(table)
    .filter((candidate) => model.includes(candidate))
    .sort((a, b) => b.length - a.length)[0];
  if (key === undefined) return 0;
  const price = table[key];
  const cached = Math.min(usage.cachedPromptTokens ?? 0, usage.promptTokens);
  const fresh = usage.promptTokens - cached;
  return (fresh * price.in + cached * (price.cachedIn ?? price.in) + usage.completionTokens * price.out) / TOKENS_PER_PRICE_UNIT;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

const NO_USAGE: StepUsage = { promptTokens: 0, completionTokens: 0 };

/** An answer that did not finish is never parsed, however complete it looks. The text goes into the retry. */
const UNFINISHED: Record<Exclude<StepFinish, "stop">, string> = {
  length: "the answer was cut off at the length limit; be more concise",
  refusal: "the answer was a refusal, not the requested JSON",
  content_filter: "the answer was stopped by a content filter before it was complete",
  other: "the answer did not finish normally",
};

function retryPrompt(prompt: StepPrompt, parseError: string): StepPrompt {
  return {
    system: prompt.system,
    user: `${prompt.user}\n\nYour previous answer could not be used: ${parseError}. Answer again with one complete JSON object in the required shape and nothing else.`,
  };
}

export async function runStep<T>(deps: StepRunnerDeps, request: StepRequest<T>): Promise<StepResult<T>> {
  const telemetry: StepTelemetry[] = [];
  const prices = parsePriceTable(getEnvString("CV_PIPELINE_PRICES"));
  const attempts = getAttemptsPerModel();
  let reason: StepFailureReason = "error";

  const record = (model: string, attempt: number, outcome: StepTelemetry["outcome"], started: number, result?: StepChatResult): void => {
    const usage = result?.usage ?? NO_USAGE;
    telemetry.push({
      step: request.step,
      model,
      attempt,
      outcome,
      ms: deps.now() - started,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      estCostUsd: result?.costUsd ?? estimateCostUsd(model, usage, prices),
    });
  };

  for (const model of request.models) {
    let prompt = request.prompt;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (request.signal?.aborted) return { ok: false, reason: "aborted", telemetry };
      const started = deps.now();
      let result: StepChatResult;
      try {
        result = await deps.chat(prompt, {
          model,
          effort: request.effort,
          maxTokens: request.maxTokens,
          temperature: request.temperature,
          signal: request.signal,
          source: `cv-pipeline:${request.step}`,
        });
      } catch (error) {
        const kind = deps.classify(error);
        if (kind === "aborted") {
          record(model, attempt, "error", started);
          return { ok: false, reason: "aborted", telemetry };
        }
        const outcome = kind === "usage_limit" || kind === "timeout" ? kind : "error";
        record(model, attempt, outcome, started);
        reason = outcome;
        if (kind === "usage_limit" || kind === "unavailable") break;
        continue;
      }

      const ending = result.finishReason;
      const parsed: ParseResult<T> =
        ending === null || ending === "stop" ? request.parse(result.content) : { ok: false, error: UNFINISHED[ending] };
      if (parsed.ok) {
        record(model, attempt, "ok", started, result);
        return { ok: true, data: parsed.data, model, telemetry };
      }
      record(model, attempt, "bad_output", started, result);
      reason = "bad_output";
      prompt = retryPrompt(request.prompt, parsed.error);
    }
  }
  return { ok: false, reason, telemetry };
}
