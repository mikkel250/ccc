/**
 * Centralized environment variable parsing and model defaults.
 *
 * Every tunable (models, tokens, temperature, eval config) flows through here.
 * Production CV generation uses `getTailorModel()` (TAILOR_MODEL); generic chat
 * defaults use `getDefaultLlmModel()` (AI_MODEL). See .env.example for the catalog.
 */
function parseEnvNumeric(
  key: string,
  defaultValue: number,
  parser: (raw: string) => number
): number {
  const raw = process.env[key];
  if (!raw) return defaultValue;
  const parsed = parser(raw);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

export function getEnvNumber(key: string, defaultValue: number): number {
  return parseEnvNumeric(key, defaultValue, (raw) => parseInt(raw, 10));
}

/**
 * Bound free-form diagnostic strings embedded in thrown errors / safe logs.
 * Default 200 chars; override via SAFE_LOG_DETAIL_MAX_CHARS.
 */
export function truncateSafeLogDetail(value: string): string {
  const max = Math.max(1, getEnvNumber("SAFE_LOG_DETAIL_MAX_CHARS", 200));
  if (value.length <= max) return value;
  return `${value.slice(0, max)}…`;
}

/** Float env parse — use for fractional thresholds (getEnvNumber uses parseInt). */
export function getEnvFloat(key: string, defaultValue: number): number {
  return parseEnvNumeric(key, defaultValue, (raw) => {
    const trimmed = raw.trim();
    // Number rejects partial junk ("0.7junk") that parseFloat would accept.
    return trimmed === "" ? Number.NaN : Number(trimmed);
  });
}

/**
 * Whole-number setting that must lie between `min` and `max`. Unset or blank:
 * the default. Anything else throws, naming the variable and not its value, so
 * a typo stops the run instead of quietly becoming another number.
 */
export function getEnvBoundedInt(key: string, defaultValue: number, min: number, max: number): number {
  const raw = process.env[key]?.trim();
  if (!raw) return defaultValue;
  const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${key} must be a whole number from ${min} to ${max}`);
  }
  return parsed;
}

export function getEnvString(key: string, defaultValue?: string): string | undefined {
  const value = process.env[key];
  if (value === undefined || value === null || value.trim() === '') {
    return defaultValue;
  }
  return value;
}

import {
  DEFAULT_EVAL_EXTRACTION_MIN_SCORE,
  DEFAULT_EVAL_EXTRACTION_MODEL,
  DEFAULT_EVAL_MODELS_CSV,
} from '../app/api/lib/eval-defaults';
import { KNOWN_PROVIDERS, type Provider } from './providers';

export function getEnvBoolean(key: string, defaultValue: boolean): boolean {
  const raw = process.env[key];
  if (!raw) return defaultValue;
  const lowered = raw.toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(lowered)) return true;
  if (['false', '0', 'no', 'off'].includes(lowered)) return false;
  return defaultValue;
}

const DEFAULT_LLM_MAX_TOKENS = 8192;
const DEFAULT_LLM_TEMPERATURE = 0.3;
const DEFAULT_LLM_MODEL = 'openrouter/openai/gpt-5.4-mini';
const DEFAULT_TAILOR_MODEL = 'anthropic/sonnet';
const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
const MIN_MAX_TOKENS = 1;
/** Max ms for a `chat()` dispatch before abort. Raise for slow frontier/reasoning. */
export const DEFAULT_LLM_TIMEOUT_MS = 300_000;

function validateDefaultModel(model: string): string {
  const slash = model.indexOf('/');
  if (slash <= 0 || slash === model.length - 1) {
    throw new Error(`Invalid AI_MODEL "${model}": must be namespaced as provider/model`);
  }
  const provider = model.slice(0, slash);
  if (!KNOWN_PROVIDERS.has(provider as Provider)) {
    throw new Error(`Unknown provider "${provider}" in AI_MODEL "${model}"`);
  }
  return model;
}

function parseMaxTokens(raw: string | undefined, limit: number): number {
  const fallback = Math.min(Math.floor(DEFAULT_LLM_MAX_TOKENS), limit);
  if (!raw) return fallback;
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < MIN_MAX_TOKENS) {
    return fallback;
  }
  return Math.min(Math.floor(parsed), limit);
}

function parseTemperature(raw: string | undefined): number {
  if (!raw) return DEFAULT_LLM_TEMPERATURE;
  const parsed = parseFloat(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_LLM_TEMPERATURE;
  return Math.min(1, Math.max(0, parsed));
}

export function getLLMConfig() {
  const maxTokensLimit = getEnvNumber('AI_MAX_TOKENS_LIMIT', 128_000);
  const maxTokens = parseMaxTokens(process.env.AI_MAX_TOKENS, maxTokensLimit);
  const temperature = parseTemperature(process.env.AI_TEMPERATURE);
  const openRouterFlex = getEnvBoolean('OPENROUTER_FLEX_ENABLED', true);
  const defaultModel = validateDefaultModel(process.env.AI_MODEL || DEFAULT_LLM_MODEL);
  return { maxTokens, temperature, openRouterFlex, defaultModel };
}

export function getDeepSeekBaseUrl(): string {
  return getEnvString('DEEPSEEK_BASE_URL', DEFAULT_DEEPSEEK_BASE_URL)!;
}

export function getDefaultLlmModel(): string {
  return getLLMConfig().defaultModel;
}

/**
 * Bound every `chat()` dispatch. Min 1ms so a zero/negative env cannot disable
 * the deadline. Caller abort signals still win when they fire first.
 */
export function getLlmTimeoutMs(): number {
  return Math.max(1, Math.floor(getEnvNumber("LLM_TIMEOUT_MS", DEFAULT_LLM_TIMEOUT_MS)));
}

export function getTailorModel(): string {
  return validateDefaultModel(process.env.TAILOR_MODEL || DEFAULT_TAILOR_MODEL);
}

/** OpenRouter-style reasoning effort levels (provider maps unsupported values). */
export const REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

function isReasoningEffort(value: string): value is ReasoningEffort {
  return (REASONING_EFFORTS as readonly string[]).includes(value);
}

/**
 * Optional explicit reasoning effort for tailor-cv LLM calls.
 * Unset/blank → omit param (provider defaults). Invalid values fail closed.
 */
export function getTailorReasoningEffort(): ReasoningEffort | undefined {
  const raw = process.env.TAILOR_REASONING_EFFORT?.trim();
  if (!raw) return undefined;
  const normalized = raw.toLowerCase();
  if (!isReasoningEffort(normalized)) {
    throw new Error(
      `TAILOR_REASONING_EFFORT must be one of: ${REASONING_EFFORTS.join(", ")} (got "${raw}")`
    );
  }
  return normalized;
}

export function getEvalModels(): string {
  return getEnvString('EVAL_MODELS', DEFAULT_EVAL_MODELS_CSV)!;
}

export function getEvalExtractionModel(): string {
  return validateDefaultModel(
    getEnvString('EVAL_EXTRACTION_MODEL', DEFAULT_EVAL_EXTRACTION_MODEL)!
  );
}

export function getEvalExtractionMinScore(): number {
  const raw = process.env.EVAL_EXTRACTION_MIN_SCORE;
  if (!raw) return DEFAULT_EVAL_EXTRACTION_MIN_SCORE;
  const parsed = parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : DEFAULT_EVAL_EXTRACTION_MIN_SCORE;
}

/**
 * Default tailor curation posture when the request omits `curationMode`.
 * Invalid/empty env falls back to strict.
 */
export function getDefaultCurationMode(): "strict" | "flexible" {
  const raw = getEnvString("TAILOR_DEFAULT_CURATION_MODE", "strict")?.trim();
  if (raw === "strict" || raw === "flexible") return raw;
  return "strict";
}

/** Default curator catalog for `npm run smoke:parity` (strict / MODEL_SELECTION production rows). */
export const DEFAULT_SMOKE_PARITY_MODELS_CSV =
  "anthropic/sonnet,deepseek/deepseek-v4-pro,openrouter/openai/gpt-5.4-mini,openrouter/google/gemini-3.1-pro-preview";

export function getSmokeParityModelsCsv(): string {
  return getEnvString("SMOKE_PARITY_MODELS", DEFAULT_SMOKE_PARITY_MODELS_CSV)!;
}
