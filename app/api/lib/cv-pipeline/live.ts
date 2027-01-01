/**
 * The CV pipeline wired to the real parts: the private pack on disk, the
 * model providers behind `chat()`, the code check, the Word builders and the
 * PDF renderer.
 *
 * Privacy: nothing here logs. Every call sets `redactFailureText`, so what
 * `chat()` logs or hands a tracer is one of this code's own settings, a whole
 * number or a word from a fixed list: never the provider's message, which can
 * echo the prompt, nor a name or id the provider wrote.
 */
import { randomBytes } from "node:crypto";
import { getEnvBoundedInt } from "../../../../lib/env";
import { getCliErrorKind, type CliErrorKind } from "../cli-provider";
import { RateLimitError } from "../errors";
import { chat, type ChatMessage, type ChatOptions, type ChatResponse } from "../llm";
import { assembleDocuments } from "./assemble";
import { checkDraft, keepsNumbersAndQualifiers, skillsFromFacts } from "./check";
import { getCheckConfigDir, loadCheckConfig } from "./check-config";
import { buildCvDocx } from "./cv-docx";
import { docxToText } from "./docx-text";
import { buildLetterDocx } from "./letter-docx";
import { getCvPackDir, loadPack } from "./pack";
import { getPipelineConfig, type CvPipelineDeps, type LayoutResult, type PipelineConfig } from "./pipeline";
import { inspectPdf, renderPdf } from "./render";
import { getRoleKindsDir, loadRoleKinds } from "./role-kinds";
import { runStep, type FailureKind, type StepChat, type StepFinish } from "./step-runner";

// ---------------------------------------------------------------------------
// Model calls
// ---------------------------------------------------------------------------

const CLI_KINDS: Record<CliErrorKind, FailureKind> = {
  usage_limit: "usage_limit",
  timeout: "timeout",
  auth: "unavailable",
  not_installed: "unavailable",
  blocked: "unavailable",
  config: "unavailable",
  bad_output: "error",
  failed: "error",
};

const USAGE_LIMIT = /(?:^|\D)429(?:\D|$)|rate limit|too many requests|quota|resource_exhausted/i;
const TIMEOUT = /timed out|timeout|etimedout/i;
const NOT_CONFIGURED = /_API_KEY\b.*\bnot set\b|\bnot configured\b/i;
/** HTTP statuses that mean this key or plan cannot be used now: retrying the same model will not help. */
const UNAVAILABLE_STATUSES = new Set([401, 402, 403]);

function httpStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status: unknown = Reflect.get(error, "status");
  return typeof status === "number" ? status : undefined;
}

/** Why a model call threw, as the step runner needs it: move to the next model, retry, or stop. */
export function classifyChatError(error: unknown): FailureKind {
  if (error instanceof Error && error.name === "AbortError") return "aborted";
  const cliKind = getCliErrorKind(error);
  if (cliKind) return CLI_KINDS[cliKind];
  if (error instanceof RateLimitError) return "usage_limit";
  const status = httpStatus(error);
  if (status === 429) return "usage_limit";
  if (status !== undefined && UNAVAILABLE_STATUSES.has(status)) return "unavailable";
  const message = error instanceof Error ? error.message : "";
  if (USAGE_LIMIT.test(message)) return "usage_limit";
  if (TIMEOUT.test(message)) return "timeout";
  if (NOT_CONFIGURED.test(message)) return "unavailable";
  return "error";
}

/**
 * Each provider's word for how an answer ended (lower-cased) in the step
 * runner's vocabulary: OpenAI-compatible `finish_reason`, Anthropic
 * `stop_reason`, Google `finishReason`, and the CLI tools, which already say
 * `stop` or `length`. `chat()` passes the provider's own word through, and v1
 * callers do not read it, so the translation lives here and not in `llm.ts`.
 */
const FINISH_REASONS = new Map<string, StepFinish>([
  ["stop", "stop"],
  ["end_turn", "stop"],
  ["stop_sequence", "stop"],
  ["length", "length"],
  ["max_tokens", "length"],
  ["model_context_window_exceeded", "length"],
  ["refusal", "refusal"],
  ["content_filter", "content_filter"],
  ["safety", "content_filter"],
  ["recitation", "content_filter"],
  ["prohibited_content", "content_filter"],
  ["blocklist", "content_filter"],
  ["spii", "content_filter"],
  ["image_safety", "content_filter"],
]);

/** Null stays null (the provider did not say). A word not in the table is `other`, never a normal stop. */
function stepFinish(raw: string | null): StepFinish | null {
  return raw === null ? null : FINISH_REASONS.get(raw.trim().toLowerCase()) ?? "other";
}

/**
 * A provider's count as a number that is safe to add up and print. An SDK
 * passes on what the provider sent unchecked, so a "count" can be any text.
 */
function reported(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export type ChatFn = (messages: ChatMessage[], systemPrompt: string, options?: ChatOptions) => Promise<ChatResponse>;

/** A pipeline step's model call, sent through `chat()` so every configured provider works. */
export function createStepChat(chatFn: ChatFn = chat): StepChat {
  return async (prompt, options) => {
    const response = await chatFn([{ role: "user", content: prompt.user }], prompt.system, {
      model: options.model,
      maxTokens: options.maxTokens,
      temperature: options.temperature,
      source: options.source,
      // A provider's error text can echo the prompt, which holds the private pack.
      redactFailureText: true,
      // A second block of text can take the first one back: the strict parsers must see the whole answer.
      allTextBlocks: true,
      ...(options.effort ? { reasoningEffort: options.effort } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const cachedPromptTokens = reported(response.usage.cachedPromptTokens);
    const costUsd = reported(response.costUsd);
    return {
      content: response.content,
      usage: {
        promptTokens: reported(response.usage.promptTokens) ?? 0,
        completionTokens: reported(response.usage.completionTokens) ?? 0,
        ...(cachedPromptTokens === undefined ? {} : { cachedPromptTokens }),
      },
      finishReason: stepFinish(response.finishReason),
      ...(costUsd === undefined ? {} : { costUsd }),
    };
  };
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

type Render = (docx: Buffer) => Promise<{ ok: true; pdf: Buffer } | { ok: false; error: string }>;
type Inspect = (pdf: Buffer) => ReturnType<typeof inspectPdf>;

/** Word file to PDF, then what its pages look like. */
export function layoutWith(render: Render = renderPdf, inspect: Inspect = inspectPdf): (docx: Buffer) => Promise<LayoutResult> {
  return async (docx) => {
    const rendered = await render(docx);
    if (!rendered.ok) return rendered;
    const inspected = await inspect(rendered.pdf);
    return inspected.ok ? { ok: true, pdf: rendered.pdf, inspection: inspected.data } : inspected;
  };
}

// ---------------------------------------------------------------------------
// Everything together
// ---------------------------------------------------------------------------

const DEFAULT_NONCE_BYTES = 8;
const MIN_NONCE_BYTES = 4;
const MAX_NONCE_BYTES = 64;

export interface LiveDepsOptions {
  /** Defaults: CV_PACK_DIR, CV_ROLE_KINDS_DIR, CV_CHECK_CONFIG_DIR. */
  packDir?: string;
  roleKindsDir?: string;
  checkConfigDir?: string;
  config?: PipelineConfig;
  chat?: ChatFn;
}

/** Reads the pack and the config files, and returns the pipeline's dependencies. Throws when either cannot be read. */
export async function createLivePipelineDeps(options: LiveDepsOptions = {}): Promise<CvPipelineDeps> {
  const [pack, roleKinds, checkConfig] = await Promise.all([
    loadPack(options.packDir ?? getCvPackDir(), { extractDocxText: docxToText }),
    loadRoleKinds(options.roleKindsDir ?? getRoleKindsDir()),
    loadCheckConfig(options.checkConfigDir ?? getCheckConfigDir()),
  ]);
  const stepChat = createStepChat(options.chat);
  const now = (): number => Date.now();
  return {
    pack,
    roleKinds,
    config: options.config ?? getPipelineConfig(),
    runStep: (request) => runStep({ chat: stepChat, classify: classifyChatError, now }, request),
    check: (draft, plan, roleKind, input) =>
      checkDraft(draft, plan, pack, {
        jobDescription: input.jobDescription,
        research: input.research,
        config: checkConfig,
        roleKind,
        company: input.company,
        role: input.role,
      }),
    skillEvidence: (draft, plan) => skillsFromFacts(draft, plan, pack, checkConfig),
    keepsNumbersAndQualifiers: (original, shortened) => keepsNumbersAndQualifiers(original, shortened, checkConfig),
    build: async (draft, plan, roleKind) => {
      const documents = assembleDocuments(draft, plan, pack, roleKind);
      return {
        cvDocx: await buildCvDocx(documents.cv),
        ...(documents.letter ? { letterDocx: await buildLetterDocx(documents.letter), letterText: documents.letterText } : {}),
        curatedJson: documents.curatedJson,
      };
    },
    layout: layoutWith(),
    nonce: () => randomBytes(getEnvBoundedInt("CV_PIPELINE_NONCE_BYTES", DEFAULT_NONCE_BYTES, MIN_NONCE_BYTES, MAX_NONCE_BYTES)).toString("hex"),
    now,
  };
}
