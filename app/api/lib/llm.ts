/**
 * Multi-provider LLM client — single entry point for every LLM call in this repo.
 *
 * Production CV generation (`tailor-cv/route.ts`), eval scripts, and future routes
 * all call `chat()`. Routing is config-driven: model strings are `provider/model`,
 * `detectProvider()` picks the integration, `dispatchProvider()` calls it.
 * Every successful or failed call is traced to LangSmith and Langfuse.
 */
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI } from '@google/genai';
import { recordLangSmithTrace, recordLangfuseTrace, type LangfusePromptRef } from './tracers';
import { toTraceOptions, type TracePayload } from './tracers/tracer';
import { getDeepSeekBaseUrl, getEnvBoolean, getEnvNumber, getLLMConfig, getDefaultLlmModel, getLlmTimeoutMs, truncateSafeLogDetail } from '../../../lib/env';
import type { ReasoningEffort } from '../../../lib/env';
import { parseNamespacedProvider, KNOWN_PROVIDERS, type Provider } from '../../../lib/providers';
import { callCli } from './cli-provider';
import { knownErrorClass } from './errors';
import anthropicModels from '../../../config/anthropic-models.json';

// Re-exported for backward compatibility — llm.ts was the historical home of
// the provider registry; see lib/providers.ts for why it moved to a leaf module.
export { KNOWN_PROVIDERS, type Provider };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatResponse {
  content: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    /** Prompt tokens served from the provider's cache; included in promptTokens. */
    cachedPromptTokens?: number;
  };
  model: string;
  finishReason: string | null;
  /** Cost reported by the provider itself (CLI tools that price a run). */
  costUsd?: number;
  /** Run time measured by the provider itself (CLI tools that report one). */
  durationMs?: number;
}

/**
 * Minimal OpenAI-compatible chat.completions.create seam used by callOpenAI /
 * callOpenRouter / callDeepSeek. Response is unknown so callers narrow safely.
 */
export interface OpenAICompatibleChatClient {
  chat: {
    completions: {
      create(
        body: {
          model: string;
          messages: ChatMessage[];
          temperature: number;
          max_tokens: number;
          [key: string]: unknown;
        },
        requestOptions?: { signal?: AbortSignal }
      ): Promise<unknown>;
    };
  };
}

export interface ChatOptions {
  temperature?: number;
  maxTokens?: number;
  model?: string;
  source?: string;
  langfusePrompt?: LangfusePromptRef | null;
  /**
   * OpenRouter flex pricing. Only `callOpenRouter` reads this; other `call*`
   * functions ignore it. Even on OpenRouter, `service_tier: flex` is attached
   * only for openai/* and google/* model IDs — OpenRouter treats flex as
   * "route only to flex endpoints", not as a silently ignored hint.
   */
  openRouterFlex?: boolean;
  /**
   * Explicit reasoning effort. When set, OpenRouter gets `reasoning.effort`;
   * DeepSeek direct gets `thinking` + `reasoning_effort` (mapped). Unset = provider default.
   */
  reasoningEffort?: ReasoningEffort;
  /**
   * Abort signal combined with `LLM_TIMEOUT_MS` inside `chat()`.
   * Caller abort (inbox lease loss) still wins when it fires first.
   */
  signal?: AbortSignal;
  /**
   * For callers that send private text. When true, everything `chat()` logs
   * or hands to a tracer for this call is the caller's own setting, a whole
   * number, or a word from a fixed list: a failure shows the provider, the
   * model, the HTTP status and a known error class; a trace holds token
   * counts and no prompt, answer or provider-written text. A provider's error
   * text can echo the prompt back, and its ids and names are its own text.
   * The thrown error and the returned answer are not changed.
   * Default: the provider's message is logged.
   */
  redactFailureText?: boolean;
  /**
   * For callers whose parser must see the whole answer. When true, `content`
   * is every block of text the provider returned, joined in order with
   * nothing between: every Anthropic text block, the text parts of every
   * Google candidate, and for the OpenAI-style providers every choice, whose
   * content may be a string or a list of text parts. A model's thinking is
   * not an answer and is left out. Default: the first block or choice only,
   * so a second block that takes the first one back is never seen.
   */
  allTextBlocks?: boolean;
  /** Test-only: inject OpenAI client */
  openaiClient?: OpenAI;
  /** Test-only: inject OpenRouter client */
  openRouterClient?: OpenAI;
  /** Test-only: inject DeepSeek client */
  deepseekClient?: OpenAI;
  /** Test-only: inject Anthropic client */
  anthropicClient?: Anthropic;
  /** Test-only: inject Google client */
  googleClient?: GoogleGenAI;
}

let openaiClient: OpenAI | null = null;
let anthropicClient: Anthropic | null = null;
let googleClient: GoogleGenAI | null = null;
let openrouterClient: OpenAI | null = null;
let deepseekClient: OpenAI | null = null;

function getOpenAI(options?: ChatOptions): OpenAI {
  if (options?.openaiClient) {
    return options.openaiClient;
  }
  if (!openaiClient) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error('OPENAI_API_KEY is not configured');
    }
    openaiClient = new OpenAI({ apiKey });
  }
  return openaiClient;
}

function getAnthropic(options?: ChatOptions): Anthropic {
  if (options?.anthropicClient) {
    return options.anthropicClient;
  }
  if (!anthropicClient) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      throw new Error('ANTHROPIC_API_KEY is not configured');
    }
    // chat() records redacted generations. Do not let the SDK export a second trace.
    anthropicClient = new Anthropic({ apiKey, openTelemetry: false });
  }
  return anthropicClient;
}

function getGoogle(options?: ChatOptions): GoogleGenAI {
  if (options?.googleClient) {
    return options.googleClient;
  }
  if (!googleClient) {
    const apiKey = process.env.GOOGLE_API_KEY;
    if (!apiKey) {
      throw new Error('GOOGLE_API_KEY is not configured');
    }
    googleClient = new GoogleGenAI({ apiKey });
  }
  return googleClient;
}

function getOpenRouter(options?: ChatOptions): OpenAI {
  if (options?.openRouterClient) {
    return options.openRouterClient;
  }
  if (!openrouterClient) {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) {
      throw new Error('OPENROUTER_API_KEY is not configured');
    }
    openrouterClient = new OpenAI({
      apiKey,
      baseURL: 'https://openrouter.ai/api/v1',
    });
  }
  return openrouterClient;
}

function getDeepSeek(options?: ChatOptions): OpenAI {
  if (options?.deepseekClient) {
    return options.deepseekClient;
  }
  if (!deepseekClient) {
    const apiKey = process.env.DEEPSEEK_API_KEY;
    if (!apiKey) {
      throw new Error('DEEPSEEK_API_KEY is not configured');
    }
    deepseekClient = new OpenAI({
      apiKey,
      baseURL: getDeepSeekBaseUrl(),
    });
  }
  return deepseekClient;
}

/**
 * Detect provider from a namespaced model string (provider/model).
 * The first slash-delimited segment must be a known provider.
 */
export function detectProvider(model: string): Provider {
  return parseNamespacedProvider(model);
}

/** Strip the provider prefix before passing model to a provider integration function. */
function stripProviderPrefix(model: string, provider: Provider): string {
  const prefix = `${provider}/`;
  return model.startsWith(prefix) ? model.slice(prefix.length) : model;
}

function formatMessages(
  messages: Omit<ChatMessage, 'role'>[] | ChatMessage[]
): ChatMessage[] {
  return messages.map((msg) => {
    if (typeof msg === 'string') {
      return { role: 'user', content: msg };
    }
    if ('role' in msg && 'content' in msg) {
      return msg as ChatMessage;
    }
    return { role: 'user', content: (msg as { content?: string }).content || String(msg) };
  });
}

/**
 * Shared OpenAI-compatible call. All three OpenAI-shape providers (OpenAI,
 * OpenRouter, DeepSeek) hit `client.chat.completions.create` with the same
 * body shape and normalize the same response fields. The deltas are entirely
 * (a) which client to use, (b) which label to attach to the "no response"
 * error message, and (c) optional extraCreateParams (OpenRouter flex/reasoning
 * or DeepSeek thinking). Transport-specific fields must be passed in by the
 * wrapper — this helper never reads ChatOptions.openRouterFlex itself.
 *
 * Keeping the three public functions as thin wrappers preserves their
 * external signatures (used by tests and internal dispatchers).
 */
async function callOpenAICompatible(options: {
  client: OpenAICompatibleChatClient;
  providerLabel: string;
  messages: Omit<ChatMessage, 'role'>[] | ChatMessage[];
  systemPrompt: string;
  model: string;
  temperature: number;
  maxTokens: number;
  extraCreateParams?: Record<string, unknown>;
  signal?: AbortSignal;
  /** See `ChatOptions.allTextBlocks`. */
  allTextBlocks?: boolean;
}): Promise<ChatResponse> {
  const {
    client,
    providerLabel,
    messages,
    systemPrompt,
    model,
    temperature,
    maxTokens,
    extraCreateParams,
    signal,
    allTextBlocks = false,
  } = options;
  const formattedMessages = formatMessages(messages);
  const fullMessages: ChatMessage[] = [
    { role: 'system', content: systemPrompt },
    ...formattedMessages,
  ];

  const response: unknown = await client.chat.completions.create(
    {
      model,
      messages: fullMessages,
      temperature,
      max_tokens: maxTokens,
      ...extraCreateParams,
    },
    signal ? { signal } : undefined,
  );

  // OpenRouter (and some gateway proxies) can return 200-shaped bodies without
  // `choices` — e.g. flex/model errors embedded as `{ error: ... }`. Guard so
  // we throw a clear provider error instead of TypeError on `choices[0]`.
  const choice = openAICompatibleChoice(response);
  const content = allTextBlocks ? openAICompatibleAllText(response) : choice?.message?.content;
  if (
    !choice?.message ||
    typeof content !== "string" ||
    content.length === 0
  ) {
    throw new Error(
      `No response from ${providerLabel}${embeddedOpenAICompatibleError(response)}`
    );
  }

  const usage = openAICompatibleUsage(response);
  const modelName = openAICompatibleModel(response);

  return {
    content,
    usage: {
      promptTokens: usage?.prompt_tokens || 0,
      completionTokens: usage?.completion_tokens || 0,
      totalTokens: usage?.total_tokens || 0,
    },
    model: modelName,
    finishReason: allTextBlocks
      ? jointFinishReason(openAICompatibleFinishReasons(response))
      : typeof choice.finish_reason === "string" ? choice.finish_reason : null,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function embeddedOpenAICompatibleError(response: unknown): string {
  if (!isPlainObject(response) || !("error" in response)) {
    return "";
  }
  try {
    const raw = JSON.stringify(response.error);
    return ` — ${truncateSafeLogDetail(raw)}`;
  } catch {
    return " — [provider error]";
  }
}

function openAICompatibleChoice(
  response: unknown
):
  | {
      message?: { content?: unknown };
      finish_reason?: unknown;
    }
  | undefined {
  if (!isPlainObject(response) || !Array.isArray(response.choices)) {
    return undefined;
  }
  const choice = response.choices[0];
  if (!isPlainObject(choice)) {
    return undefined;
  }
  const message = choice.message;
  return {
    message: isPlainObject(message)
      ? { content: message.content }
      : undefined,
    finish_reason: choice.finish_reason,
  };
}

/**
 * The text of every choice in the answer, in order, joined with nothing
 * between. A choice's content is a string or a list of parts; of a list, the
 * `text` of each part that has one (a refusal part has none).
 */
function openAICompatibleAllText(response: unknown): string {
  if (!isPlainObject(response) || !Array.isArray(response.choices)) return "";
  return response.choices
    .map((choice: unknown): string => {
      const message: unknown = isPlainObject(choice) ? choice.message : undefined;
      const content: unknown = isPlainObject(message) ? message.content : undefined;
      if (typeof content === "string") return content;
      if (!Array.isArray(content)) return "";
      return content
        .map((part: unknown): string => (isPlainObject(part) && typeof part.text === "string" ? part.text : ""))
        .join("");
    })
    .join("");
}

/**
 * How an answer made of several choices or candidates ended, when the text of
 * all of them is used: the first ending that is not the provider's normal
 * `stop`, so a cut-off or refused one is never hidden behind a finished one.
 */
function jointFinishReason(reasons: unknown[]): string | null {
  const given = reasons.filter((reason): reason is string => typeof reason === "string" && reason !== "");
  return given.find((reason) => reason.toLowerCase() !== "stop") ?? given[0] ?? null;
}

function openAICompatibleFinishReasons(response: unknown): unknown[] {
  if (!isPlainObject(response) || !Array.isArray(response.choices)) return [];
  return response.choices.map((choice: unknown) => (isPlainObject(choice) ? choice.finish_reason : undefined));
}

function openAICompatibleUsage(
  response: unknown
):
  | {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
    }
  | undefined {
  if (!isPlainObject(response) || !isPlainObject(response.usage)) {
    return undefined;
  }
  const { prompt_tokens, completion_tokens, total_tokens } = response.usage;
  return {
    prompt_tokens: typeof prompt_tokens === "number" ? prompt_tokens : undefined,
    completion_tokens:
      typeof completion_tokens === "number" ? completion_tokens : undefined,
    total_tokens: typeof total_tokens === "number" ? total_tokens : undefined,
  };
}

function openAICompatibleModel(response: unknown): string {
  if (!isPlainObject(response) || typeof response.model !== "string") {
    return "";
  }
  return response.model;
}

async function callOpenAI(
  messages: Omit<ChatMessage, 'role'>[] | ChatMessage[],
  systemPrompt: string,
  options: ChatOptions = {}
): Promise<ChatResponse> {
  const { maxTokens: defaultMaxTokens, temperature: defaultTemperature } = getLLMConfig();
  const {
    temperature = defaultTemperature,
    maxTokens = defaultMaxTokens,
    model,
  } = options;

  if (!model) throw new Error('model is required for callOpenAI');

  return callOpenAICompatible({
    client: getOpenAI(options),
    providerLabel: 'OpenAI',
    messages,
    systemPrompt,
    model,
    temperature,
    maxTokens,
    signal: options.signal,
    allTextBlocks: options.allTextBlocks === true,
  });
}

/**
 * OpenRouter unified reasoning param. Unset effort → omit (provider default).
 * @see https://openrouter.ai/docs/guides/best-practices/reasoning-tokens
 */
export function buildOpenRouterReasoningParams(
  effort: ReasoningEffort | undefined
): { reasoning: { effort: ReasoningEffort } } | undefined {
  if (!effort) return undefined;
  return { reasoning: { effort } };
}

/** Vendors whose OpenRouter endpoints support `service_tier: flex`. */
const OPENROUTER_FLEX_VENDORS = new Set(["openai", "google"]);

/**
 * First vendor segment of an OpenRouter API model id (`openai/gpt-4o`,
 * `google/gemini-…`, `deepseek/…`). Accepts an optional `openrouter/` prefix
 * if a caller skipped dispatch stripping.
 */
export function openRouterModelVendor(apiModel: string): string {
  const parts = apiModel.split("/").filter((part) => part.length > 0);
  if (parts[0] === "openrouter" && parts[1]) {
    return parts[1];
  }
  return parts[0] ?? "";
}

/**
 * OpenRouter `service_tier: flex` restricts routing to flex endpoints.
 * Attach it only for vendors that actually publish those endpoints.
 */
export function shouldAttachOpenRouterFlex(apiModel: string): boolean {
  return OPENROUTER_FLEX_VENDORS.has(openRouterModelVendor(apiModel));
}

/**
 * DeepSeek direct API thinking controls.
 * Direct API only supports thinking on/off + reasoning_effort high|max.
 * OpenRouter-style medium/low/minimal map to high; xhigh/max → max; none → disabled.
 */
export function buildDeepSeekThinkingParams(
  effort: ReasoningEffort | undefined
):
  | { thinking: { type: "disabled" } }
  | { thinking: { type: "enabled" }; reasoning_effort: "high" | "max" }
  | undefined {
  if (!effort) return undefined;
  if (effort === "none") {
    return { thinking: { type: "disabled" } };
  }
  if (effort === "xhigh" || effort === "max") {
    return { thinking: { type: "enabled" }, reasoning_effort: "max" };
  }
  return { thinking: { type: "enabled" }, reasoning_effort: "high" };
}

export async function callOpenRouter(
  messages: Omit<ChatMessage, 'role'>[] | ChatMessage[],
  systemPrompt: string,
  options: ChatOptions = {},
  clientOverride?: OpenAICompatibleChatClient
): Promise<ChatResponse> {
  const {
    maxTokens: defaultMaxTokens,
    temperature: defaultTemperature,
    openRouterFlex: defaultOpenRouterFlex,
  } = getLLMConfig();
  const {
    temperature = defaultTemperature,
    maxTokens = defaultMaxTokens,
    model,
    openRouterFlex = defaultOpenRouterFlex,
    reasoningEffort,
  } = options;

  if (!model) throw new Error('model is required for callOpenRouter');

  const extraCreateParams: Record<string, unknown> = {
    ...(openRouterFlex && shouldAttachOpenRouterFlex(model)
      ? { service_tier: "flex" as const }
      : {}),
    ...buildOpenRouterReasoningParams(reasoningEffort),
  };

  return callOpenAICompatible({
    client: clientOverride ?? getOpenRouter(options),
    providerLabel: 'OpenRouter',
    messages,
    systemPrompt,
    model,
    temperature,
    maxTokens,
    extraCreateParams:
      Object.keys(extraCreateParams).length > 0 ? extraCreateParams : undefined,
    signal: options.signal,
    allTextBlocks: options.allTextBlocks === true,
  });
}

export async function callDeepSeek(
  messages: Omit<ChatMessage, 'role'>[] | ChatMessage[],
  systemPrompt: string,
  options: ChatOptions = {}
): Promise<ChatResponse> {
  const { maxTokens: defaultMaxTokens, temperature: defaultTemperature } = getLLMConfig();
  const {
    temperature = defaultTemperature,
    maxTokens = defaultMaxTokens,
    model,
    reasoningEffort,
  } = options;

  if (!model) throw new Error('model is required for callDeepSeek');

  // Sole strip site for deepseek (dispatchProvider skips it for this provider —
  // see the comment there) since callDeepSeek is also invoked directly from
  // tests where the prefix may still be present.
  const apiModel = stripProviderPrefix(model, 'deepseek');

  return callOpenAICompatible({
    client: getDeepSeek(options),
    providerLabel: 'DeepSeek',
    messages,
    systemPrompt,
    model: apiModel,
    temperature,
    maxTokens,
    extraCreateParams: buildDeepSeekThinkingParams(reasoningEffort),
    signal: options.signal,
    allTextBlocks: options.allTextBlocks === true,
  });
}

type AnthropicModelAlias = keyof typeof anthropicModels;

function isAnthropicAlias(s: string): s is AnthropicModelAlias {
  return s in anthropicModels;
}

/** Is the model string already a versioned ID that needs no resolution? */
function isVersionedModelId(model: string): boolean {
  return /\d{6,}|\d+\.\d+|\bclaude-\d|\bclaude-[a-z]+-\d/.test(model);
}

function detectAnthropicFamily(model: string): AnthropicModelAlias | null {
  const lower = model.toLowerCase();
  if (lower.includes('sonnet')) return 'sonnet';
  if (lower.includes('opus')) return 'opus';
  if (lower.includes('haiku')) return 'haiku';
  return null;
}

const resolvedModelCache = new Map<AnthropicModelAlias, { id: string; ts: number }>();

function pickVersionedAnthropicModelId(
  family: AnthropicModelAlias,
  discoveredIds: string[],
): string | null {
  const pinned = anthropicModels[family];
  const versioned = discoveredIds.filter(
    (id) => id.includes(family) && isVersionedModelId(id),
  );
  if (versioned.includes(pinned)) return pinned;
  if (versioned.length === 0) return null;
  return versioned.sort((a, b) => b.length - a.length)[0];
}

async function resolveLatestModelId(
  family: AnthropicModelAlias,
  client: Anthropic,
  signal?: AbortSignal,
  redactFailureText = false,
): Promise<string> {
  const cacheTtlMs = getEnvNumber('ANTHROPIC_MODEL_CACHE_TTL_MS', 7 * 24 * 60 * 60 * 1000);
  const cached = resolvedModelCache.get(family);
  if (cached && Date.now() - cached.ts < cacheTtlMs) return cached.id;

  try {
    const page = await client.models.list(
      {},
      signal ? { signal } : undefined,
    );
    const resolved = pickVersionedAnthropicModelId(
      family,
      page.data.map((m) => m.id),
    );
    if (resolved) {
      resolvedModelCache.set(family, { id: resolved, ts: Date.now() });
      return resolved;
    }
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    const message = redactFailureText
      ? knownErrorClass(error)
      : error instanceof Error ? error.message : String(error);
    console.warn(
      `Anthropic models.list() failed for family "${family}"; using ${cached ? 'stale cache' : 'pinned fallback'}. Reason: ${message}`,
    );
  }

  if (cached) return cached.id;
  return anthropicModels[family];
}

/** Internal to callAnthropic: strips anthropic/ prefix and resolves aliases to versioned IDs. */
async function normalizeAnthropicModel(
  model: string,
  client: Anthropic,
  signal?: AbortSignal,
  redactFailureText = false,
): Promise<string> {
  const cleaned = model.replace(/^anthropic\//, '');
  if (isVersionedModelId(cleaned)) return cleaned;

  if (isAnthropicAlias(cleaned)) return resolveLatestModelId(cleaned, client, signal, redactFailureText);

  const family = detectAnthropicFamily(cleaned);
  if (family) return resolveLatestModelId(family, client, signal, redactFailureText);

  return cleaned;
}

export async function callAnthropic(
  messages: Omit<ChatMessage, 'role'>[] | ChatMessage[],
  systemPrompt: string,
  options: ChatOptions = {}
): Promise<ChatResponse> {
  const { maxTokens: defaultMaxTokens } = getLLMConfig();
  const { maxTokens = defaultMaxTokens, model: rawModel } = options;

  if (!rawModel) throw new Error('model is required for callAnthropic');

  const anthropic = getAnthropic(options);
  const model = await normalizeAnthropicModel(rawModel, anthropic, options.signal, options.redactFailureText === true);

  const formattedMessages = formatMessages(messages);
  const claudeMessages = formattedMessages
    .filter(msg => msg.role !== 'system')
    .map(msg => ({
      role: msg.role as 'user' | 'assistant',
      content: msg.content,
    }));

  // The API rejects cache_control on an empty text block.
  const cacheSystemPrompt =
    systemPrompt !== '' && getEnvBoolean('ANTHROPIC_PROMPT_CACHE_ENABLED', true);

  const response = await anthropic.messages.create(
    {
      model,
      system: cacheSystemPrompt
        ? [{ type: 'text' as const, text: systemPrompt, cache_control: { type: 'ephemeral' as const } }]
        : systemPrompt,
      messages: claudeMessages,
      max_tokens: maxTokens,
    },
    options.signal ? { signal: options.signal } : undefined,
  );

  const textBlocks = response.content.flatMap((block) => (block.type === 'text' ? [block.text] : []));
  if (textBlocks.length === 0) {
    throw new Error('No text response from Claude!');
  }
  // By default the first text block; with `allTextBlocks`, all of them in order.
  const content = options.allTextBlocks === true ? textBlocks.join('') : textBlocks[0];

  // input_tokens excludes cache reads and writes; promptTokens counts them all.
  const { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens } =
    response.usage;
  const promptTokens =
    input_tokens + (cache_read_input_tokens ?? 0) + (cache_creation_input_tokens ?? 0);

  return {
    content,
    usage: {
      promptTokens,
      completionTokens: output_tokens,
      totalTokens: promptTokens + output_tokens,
      ...(typeof cache_read_input_tokens === 'number'
        ? { cachedPromptTokens: cache_read_input_tokens }
        : {}),
    },
    model: response.model,
    finishReason: response.stop_reason,
  };
}

/** Google's words for how a candidate ended (`FinishReason`) and why a prompt was blocked (`BlockedReason`). */
const GOOGLE_FINISH_REASONS: ReadonlySet<string> = new Set([
  'FINISH_REASON_UNSPECIFIED', 'STOP', 'MAX_TOKENS', 'SAFETY', 'RECITATION', 'LANGUAGE', 'OTHER', 'BLOCKLIST',
  'PROHIBITED_CONTENT', 'SPII', 'MALFORMED_FUNCTION_CALL', 'IMAGE_SAFETY', 'UNEXPECTED_TOOL_CALL',
]);
const GOOGLE_BLOCK_REASONS: ReadonlySet<string> = new Set([
  'BLOCKED_REASON_UNSPECIFIED', 'SAFETY', 'OTHER', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'IMAGE_SAFETY', 'MODEL_ARMOR',
]);

/** `value` when it is one of `known`, `null` when the provider gave none, else the fixed word `other`. */
function knownWord(value: unknown, known: ReadonlySet<string>): string {
  if (value === undefined || value === null) return 'null';
  return typeof value === 'string' && known.has(value) ? value : 'other';
}

/** A count as the provider reported it, or 0 when it is not a whole number. */
function wholeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) ? value : 0;
}

/**
 * PII-safe diagnostic when Google generateContent returns no .text.
 * Never includes response body or candidate content — only structural metadata.
 *
 * With `redact`, every field is a whole number or one of Google's known words
 * (anything else reads `other`), and the response id and model version, which
 * are text the provider writes, are left out.
 */
export function describeGoogleEmptyContentResponse(response: unknown, redact = false): string {
  if (response === null || typeof response !== 'object') {
    return `responseType=${response === null ? 'null' : typeof response}`;
  }
  if (redact) return describeGoogleEmptyContentRedacted(response);

  const r = response as {
    candidates?: Array<{
      finishReason?: string;
      index?: number;
    }> | null;
    promptFeedback?: {
      blockReason?: string;
    } | null;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      totalTokenCount?: number;
    } | null;
    modelVersion?: string;
    responseId?: string;
  };

  const candidates = Array.isArray(r.candidates) ? r.candidates : [];
  const finishReasons = candidates
    .map((c, i) => `${c?.index ?? i}:${c?.finishReason ?? 'null'}`)
    .join(',');
  const usage = r.usageMetadata;
  const usagePart =
    usage && typeof usage === 'object'
      ? `promptTokens=${usage.promptTokenCount ?? 0},candidatesTokens=${usage.candidatesTokenCount ?? 0},totalTokens=${usage.totalTokenCount ?? 0}`
      : 'usage=null';

  return [
    `candidateCount=${candidates.length}`,
    `finishReasons=[${finishReasons}]`,
    `blockReason=${r.promptFeedback?.blockReason ?? 'null'}`,
    usagePart,
    `modelVersion=${r.modelVersion ?? 'null'}`,
    `responseId=${r.responseId ?? 'null'}`,
  ].join(' ');
}

/** Candidates whose ending is listed one by one in the redacted line; the count says how many there were. */
const GOOGLE_REDACTED_CANDIDATES_LISTED = 8;

function describeGoogleEmptyContentRedacted(response: object): string {
  const field = (from: unknown, name: string): unknown =>
    from !== null && typeof from === 'object' ? Reflect.get(from, name) : undefined;
  const rawCandidates: unknown = field(response, 'candidates');
  const candidates: unknown[] = Array.isArray(rawCandidates) ? rawCandidates : [];
  const finishReasons = candidates
    .slice(0, GOOGLE_REDACTED_CANDIDATES_LISTED)
    .map((candidate) => knownWord(field(candidate, 'finishReason'), GOOGLE_FINISH_REASONS))
    .join(',');
  const usage: unknown = field(response, 'usageMetadata');
  const usagePart =
    usage !== null && typeof usage === 'object'
      ? `promptTokens=${wholeNumber(field(usage, 'promptTokenCount'))},candidatesTokens=${wholeNumber(field(usage, 'candidatesTokenCount'))},totalTokens=${wholeNumber(field(usage, 'totalTokenCount'))}`
      : 'usage=null';
  return [
    `candidateCount=${candidates.length}`,
    `finishReasons=[${finishReasons}]`,
    `blockReason=${knownWord(field(field(response, 'promptFeedback'), 'blockReason'), GOOGLE_BLOCK_REASONS)}`,
    usagePart,
  ].join(' ');
}

async function callGoogle(
  messages: Omit<ChatMessage, 'role'>[] | ChatMessage[],
  systemPrompt: string,
  options: ChatOptions
): Promise<ChatResponse> {
  const { maxTokens: defaultMaxTokens, temperature: defaultTemperature } = getLLMConfig();
  const { temperature = defaultTemperature, maxTokens = defaultMaxTokens, model } = options;

  if (!model) throw new Error('model is required for callGoogle');

  const formattedMessages = formatMessages(messages);
  // systemInstruction already carries the system prompt — exclude any system
  // turns from contents so they are not remapped as ordinary user messages.
  const contents = formattedMessages
    .filter((msg) => msg.role !== 'system')
    .map((msg) => ({
      role: msg.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: msg.content }],
    }));

  const response = await getGoogle(options).models.generateContent({
    model: model,
    contents,
    config: {
      systemInstruction: systemPrompt,
      temperature,
      maxOutputTokens: maxTokens,
      ...(options.signal ? { abortSignal: options.signal } : {}),
    },
  });

  const content = options.allTextBlocks === true ? googleAllText(response) : response.text;
  if (!content) {
    console.log('Google empty content response:', describeGoogleEmptyContentResponse(response, options.redactFailureText === true));
    throw new Error('No text content in response from Google');
  }

  const usage = (response as { usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number } }).usage || {};

  return {
    content,
    usage: {
      promptTokens: usage.promptTokens || 0,
      completionTokens: usage.completionTokens || 0,
      totalTokens: usage.totalTokens || (usage.promptTokens || 0) + (usage.completionTokens || 0),
    },
    model: model,
    finishReason: googleFinishReason(response, options.allTextBlocks === true),
  };
}

/**
 * The text parts of every candidate, in order, joined with nothing between.
 * The SDK's `text` reads the first candidate only. A part marked `thought` is
 * the model's thinking, not its answer, and is left out, as the SDK does.
 */
function googleAllText(response: unknown): string {
  const field = (from: unknown, name: string): unknown =>
    from !== null && typeof from === 'object' ? Reflect.get(from, name) : undefined;
  const candidates: unknown = field(response, 'candidates');
  if (!Array.isArray(candidates)) return '';
  return candidates
    .flatMap((candidate: unknown): unknown[] => {
      const parts: unknown = field(field(candidate, 'content'), 'parts');
      return Array.isArray(parts) ? parts : [];
    })
    .map((part: unknown): string => {
      const text: unknown = field(part, 'text');
      return typeof text === 'string' && field(part, 'thought') !== true ? text : '';
    })
    .join('');
}

/**
 * How the first candidate ended (`STOP`, `MAX_TOKENS`, `SAFETY`, ...). The SDK
 * reports it per candidate; a top-level value is read as a fallback. With
 * `all`, every candidate counts, since the text of every one is used.
 */
function googleFinishReason(response: unknown, all: boolean): string | null {
  if (response === null || typeof response !== 'object') return null;
  const candidates: unknown = Reflect.get(response, 'candidates');
  if (all && Array.isArray(candidates)) {
    const joint = jointFinishReason(
      candidates.map((each: unknown) => (each !== null && typeof each === 'object' ? Reflect.get(each, 'finishReason') : undefined)),
    );
    if (joint !== null) return joint;
  }
  const first: unknown = Array.isArray(candidates) ? candidates[0] : undefined;
  const perCandidate: unknown = first !== null && typeof first === 'object' ? Reflect.get(first, 'finishReason') : undefined;
  if (typeof perCandidate === 'string' && perCandidate !== '') return perCandidate;
  const topLevel: unknown = Reflect.get(response, 'finishReason');
  return typeof topLevel === 'string' && topLevel !== '' ? topLevel : null;
}

/** Routes to the provider-specific API integration. Adding a provider = new case + env key, not routing if-chains elsewhere. */
export async function dispatchProvider(
  provider: Provider,
  messages: Omit<ChatMessage, 'role'>[] | ChatMessage[],
  systemPrompt: string,
  options: ChatOptions
): Promise<ChatResponse> {
  // deepseek is excluded here — callDeepSeek strips its own prefix (tests call
  // it directly with a prefixed model string), so stripping here too would be
  // a redundant double-strip. cli keeps the whole `cli/<tool>/<model>` string
  // for parseCliModel. Every other provider strips only at dispatch.
  const strippedModel =
    options.model && provider !== 'deepseek' && provider !== 'cli'
      ? stripProviderPrefix(options.model, provider)
      : options.model;
  const strippedOptions = { ...options, model: strippedModel };

  switch (provider) {
    case 'openai':
      return await callOpenAI(messages, systemPrompt, strippedOptions);
    case 'openrouter':
      return await callOpenRouter(messages, systemPrompt, strippedOptions, options.openRouterClient);
    case 'anthropic':
      return await callAnthropic(messages, systemPrompt, strippedOptions);
    case 'google':
      return await callGoogle(messages, systemPrompt, strippedOptions);
    case 'deepseek':
      return await callDeepSeek(messages, systemPrompt, strippedOptions);
    case 'cli':
      return await callCli(formatMessages(messages), systemPrompt, strippedOptions);
    default: {
      const _exhaustive: never = provider;
      throw new Error(`Unknown provider: ${_exhaustive}`);
    }
  }
}

function isTransientUpstreamFailure(message: string): boolean {
  if (
    message.includes('timed out') ||
    message.includes('timeout') ||
    message.includes('connection error') ||
    message.includes('econnreset') ||
    message.includes('econnrefused') ||
    message.includes('etimedout') ||
    message.includes('socket hang up') ||
    message.includes('rate limit reached') ||
    message.includes('rate limit exceeded') ||
    message.includes('too many requests')
  ) {
    return true;
  }
  return /(?:^|[^\d])429(?:[^\d]|$)/.test(message);
}

export function isLlmServiceError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes('openai') ||
    m.includes('anthropic') ||
    m.includes('google') ||
    m.includes('openrouter') ||
    m.includes('deepseek') ||
    m.includes('openrouter_api_key') ||
    m.includes('deepseek_api_key') ||
    m.includes('cli provider') ||
    m.includes('quota') ||
    m.includes('resource_exhausted') ||
    isTransientUpstreamFailure(m)
  );
}

/**
 * What the tracers are given for a call made with `redactFailureText`: the
 * caller's own settings and whole-number token counts. No prompt, no answer,
 * and nothing else the provider wrote (its model name, its finish word).
 */
function buildRedactedTracePayload(params: {
  provider: Provider;
  model: string;
  response: ChatResponse;
  startTime: number;
  options: ChatOptions;
}): TracePayload {
  const { promptTokens, completionTokens, totalTokens, cachedPromptTokens } = params.response.usage;
  return {
    provider: params.provider,
    model: params.model,
    messages: [],
    systemPrompt: '',
    response: {
      content: '',
      usage: {
        promptTokens: wholeNumber(promptTokens),
        completionTokens: wholeNumber(completionTokens),
        totalTokens: wholeNumber(totalTokens),
        ...(cachedPromptTokens === undefined ? {} : { cachedPromptTokens: wholeNumber(cachedPromptTokens) }),
      },
      model: params.model,
      finishReason: null,
    },
    startTime: params.startTime,
    options: toTraceOptions(params.options),
    langfusePrompt: params.options.langfusePrompt ?? null,
  };
}

function buildLlmTracePayload(params: {
  provider: Provider;
  model: string;
  messages: Omit<ChatMessage, 'role'>[] | ChatMessage[];
  systemPrompt: string;
  response: ChatResponse;
  startTime: number;
  options: ChatOptions;
}): TracePayload {
  if (params.options.redactFailureText === true) return buildRedactedTracePayload(params);
  return {
    provider: params.provider,
    model: params.model,
    messages: formatMessages(params.messages),
    systemPrompt: params.systemPrompt,
    response: params.response,
    startTime: params.startTime,
    options: toTraceOptions(params.options),
    langfusePrompt: params.options.langfusePrompt ?? null,
  };
}

/**
 * What `chat()` logs and traces for a failed call. By default the error's own
 * message. With `redact`, fixed fields only: the caller's model string, the
 * HTTP status when it is a whole number, and an error class from the fixed
 * list in `knownErrorClass`. A provider's message can quote the prompt it was
 * sent, and an error's name is text its thrower chose.
 */
export function describeChatFailure(error: unknown, model: string, redact: boolean): string {
  if (!redact) return error instanceof Error ? error.message : String(error);
  const rawStatus: unknown = error !== null && typeof error === 'object' ? Reflect.get(error, 'status') : undefined;
  const status = typeof rawStatus === 'number' && Number.isInteger(rawStatus) ? String(rawStatus) : 'none';
  return `model=${model} status=${status} error=${knownErrorClass(error)}`;
}

/**
 * Referenced abort timer. AbortSignal.timeout() is unref'd, so a hung
 * provider call that is the only pending work never fires the deadline.
 */
function llmAbortAfter(timeoutMs: number): {
  signal: AbortSignal;
  cancel: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    cancel: () => clearTimeout(timer),
  };
}

function combineAbortSignals(
  left: AbortSignal,
  right: AbortSignal
): { signal: AbortSignal; dispose: () => void } {
  if (left.aborted || right.aborted) {
    const aborted = new AbortController();
    aborted.abort();
    return { signal: aborted.signal, dispose: () => {} };
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  left.addEventListener("abort", abort, { once: true });
  right.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      left.removeEventListener("abort", abort);
      right.removeEventListener("abort", abort);
    },
  };
}

function llmTimeoutError(timeoutMs: number): Error {
  return new Error(`LLM request timed out after ${timeoutMs}ms`);
}

/**
 * Bound `work` by the deadline even when the provider SDK ignores AbortSignal.
 * `abortSignal` is the same combined signal passed to the SDK, so caller abort
 * also fails closed. Caller abort is not rewritten as a timeout. The abort
 * listener is removed when `work` settles so a successful call does not leak
 * a pending rejector.
 */
async function raceWithLlmDeadline<T>(
  work: Promise<T>,
  deadline: { signal: AbortSignal; cancel: () => void },
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  abortSignal: AbortSignal
): Promise<T> {
  try {
    return await new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        cleanup();
        if (callerSignal?.aborted) {
          reject(new DOMException("The operation was aborted", "AbortError"));
          return;
        }
        reject(llmTimeoutError(timeoutMs));
      };
      const cleanup = (): void => {
        abortSignal.removeEventListener("abort", onAbort);
        deadline.cancel();
      };
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      abortSignal.addEventListener("abort", onAbort, { once: true });
      work.then(
        (value) => {
          cleanup();
          resolve(value);
        },
        (error: unknown) => {
          cleanup();
          if (deadline.signal.aborted && !callerSignal?.aborted) {
            reject(llmTimeoutError(timeoutMs));
            return;
          }
          reject(error);
        }
      );
    });
  } finally {
    deadline.cancel();
    void work.catch(() => {});
  }
}

/**
 * Central entry for all LLM chat completions. Resolves model from options or AI_MODEL,
 * dispatches to the correct provider integration, and records traces for observability.
 * Every dispatch is bounded by `LLM_TIMEOUT_MS` (default 5 min), except `cli`,
 * which is awaited until `callCli` settles: it applies `CLI_TIMEOUT_MS` itself
 * and returns only once its process is gone. The awaited
 * Langfuse record that follows is separately bounded by `LANGFUSE_FLUSH_TIMEOUT_MS`.
 */
export async function chat(
  messages: Omit<ChatMessage, 'role'>[] | ChatMessage[],
  systemPrompt: string,
  options: ChatOptions = {}
): Promise<ChatResponse> {
  const model = options.model || getDefaultLlmModel();
  const provider = detectProvider(model);
  const startTime = Date.now();
  const callerSignal = options.signal;
  const dispatch = (signal: AbortSignal | undefined): Promise<ChatResponse> =>
    dispatchProvider(provider, messages, systemPrompt, {
      ...options,
      model,
      signal,
    });
  let disposeSignals = (): void => {};

  console.log(`LLM dispatch: ${model} (${provider})`);

  try {
    let response: ChatResponse;
    if (provider === 'cli') {
      // Awaited to the end, never raced: callCli owns its deadline, abort
      // handling and kill grace, and settles only after its process is dead
      // and its temp directory removed. Settling a cancellation earlier would
      // let a retry overlap a CLI that is still running.
      response = await dispatch(callerSignal);
    } else {
      const timeoutMs = getLlmTimeoutMs();
      const deadline = llmAbortAfter(timeoutMs);
      const combined = callerSignal
        ? combineAbortSignals(callerSignal, deadline.signal)
        : { signal: deadline.signal, dispose: () => {} };
      disposeSignals = combined.dispose;
      response = await raceWithLlmDeadline(
        dispatch(combined.signal),
        deadline,
        timeoutMs,
        callerSignal,
        combined.signal
      );
    }

    const tracePayload = buildLlmTracePayload({
      provider,
      model,
      messages,
      systemPrompt,
      response,
      startTime,
      options,
    });

    recordLangSmithTrace(tracePayload);
    // Awaited so flush can finish, but bounded inside recordLangfuseTrace
    // (LANGFUSE_FLUSH_TIMEOUT_MS) so a slow backend cannot hold the request
    // open after the provider dispatch returns.
    await recordLangfuseTrace(tracePayload);

    return response;
  } catch (error: unknown) {
    const errorMessage = describeChatFailure(error, model, options.redactFailureText === true);
    console.log('%s failed:', provider, errorMessage);

    const errorResponse: ChatResponse = {
      content: `Error: ${errorMessage}`,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      model,
      finishReason: null,
    };

    const tracePayload = buildLlmTracePayload({
      provider,
      model,
      messages,
      systemPrompt,
      response: errorResponse,
      startTime,
      options,
    });

    // LangSmith trace is fire-and-forget (matches success path).
    recordLangSmithTrace(tracePayload);

    // Langfuse trace MUST be awaited so `flushLangfuseTraces()` (exportMode: "immediate")
    // completes before the serverless container is frozen. The await is bounded by
    // LANGFUSE_FLUSH_TIMEOUT_MS inside recordLangfuseTrace; a timeout warns and
    // continues so tracing cannot hold the error path open.
    await recordLangfuseTrace(tracePayload);

    throw error;
  } finally {
    disposeSignals();
  }
}
