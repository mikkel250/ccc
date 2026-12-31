/**
 * `cli` LLM provider: runs Claude Code, Pi or Cursor on the owner's own machine
 * so a call bills a subscription instead of an API key.
 *
 * Model strings are `cli/<tool>/<model>`. The prompt travels on stdin only, the
 * process gets an allowlisted environment and an empty temp directory, and
 * error messages never carry prompt or output text.
 *
 * The direct Codex CLI is refused: `codex exec --sandbox read-only` still lets
 * the model read files. OpenAI models run through Pi (`cli/pi/openai-codex/...`).
 */
import { constants as bufferConstants } from "node:buffer";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  getEnvNumber,
  getEnvString,
  type ReasoningEffort,
} from "../../../lib/env";
import {
  resolveCliBinary,
  runCliProcess,
  type CliProcessInput,
  type CliProcessResult,
} from "./cli-process";
import {
  CLI_TOOLS,
  isCliTool,
  optionalNumber,
  type CliOutcome,
  type CliTool,
} from "./cli-tools";
import { isProductionLikeDeploy } from "./tailor-auth";
import type { ChatMessage, ChatOptions, ChatResponse } from "./llm";

export type { CliTool } from "./cli-tools";

export type CliErrorKind =
  | "usage_limit"
  | "timeout"
  | "auth"
  | "not_installed"
  | "blocked"
  | "config"
  | "bad_output"
  | "failed";

export class CliProviderError extends Error {
  constructor(
    readonly kind: CliErrorKind,
    message: string
  ) {
    super(message);
    this.name = "CliProviderError";
  }
}

export function getCliErrorKind(error: unknown): CliErrorKind | undefined {
  return error instanceof CliProviderError ? error.kind : undefined;
}

export function isCliUsageLimitError(error: unknown): boolean {
  return getCliErrorKind(error) === "usage_limit";
}

const DEFAULT_CLI_TIMEOUT_MS = 600_000;
const DEFAULT_CLI_KILL_GRACE_MS = 5_000;
const DEFAULT_CLI_AUTH_CHECK_TIMEOUT_MS = 30_000;
const DEFAULT_CLI_MAX_OUTPUT_BYTES = 8_388_608;
const DEFAULT_CLI_TREE_SNAPSHOT_TIMEOUT_MS = 2_000;
const DEFAULT_CLI_USAGE_LIMIT_PATTERNS =
  "hit your .* limit,usage limit,out of usage,rate limit,quota";
const DEFAULT_CLI_PI_SUBSCRIPTION_PROVIDERS = "openai-codex";
const DEFAULT_CLI_FIXED_SYSTEM_PROMPT =
  "Follow the instructions in the <system> block of the input and reply with the requested output only.";

function getCliTimeoutMs(): number {
  return Math.max(1, getEnvNumber("CLI_TIMEOUT_MS", DEFAULT_CLI_TIMEOUT_MS));
}

function getCliKillGraceMs(): number {
  return Math.max(
    1,
    getEnvNumber("CLI_KILL_GRACE_MS", DEFAULT_CLI_KILL_GRACE_MS)
  );
}

/**
 * Most output a run may print. Never above what one string can hold, so the
 * captured output can always be decoded, however large the setting.
 */
export function getCliMaxOutputBytes(): number {
  return Math.min(
    bufferConstants.MAX_STRING_LENGTH,
    Math.max(
      1,
      getEnvNumber("CLI_MAX_OUTPUT_BYTES", DEFAULT_CLI_MAX_OUTPUT_BYTES)
    )
  );
}

function getCliTreeSnapshotTimeoutMs(): number {
  return Math.max(
    1,
    getEnvNumber(
      "CLI_TREE_SNAPSHOT_TIMEOUT_MS",
      DEFAULT_CLI_TREE_SNAPSHOT_TIMEOUT_MS
    )
  );
}

function getCliAuthCheckTimeoutMs(): number {
  return Math.max(
    1,
    getEnvNumber(
      "CLI_AUTH_CHECK_TIMEOUT_MS",
      DEFAULT_CLI_AUTH_CHECK_TIMEOUT_MS
    )
  );
}

/**
 * The longest one cli call can take by this provider's own timers: the login
 * check, the model run, and for each of the two a process listing and a kill
 * grace period. `chat()` applies no deadline of its own to a cli call; this is
 * for callers that need to size a deadline around one.
 */
export function getCliCallDeadlineMs(): number {
  return (
    getCliAuthCheckTimeoutMs() +
    getCliTimeoutMs() +
    2 * (getCliTreeSnapshotTimeoutMs() + getCliKillGraceMs())
  );
}

/** Named so the refusal can point at the supported route instead of "unknown tool". */
const UNSUPPORTED_CODEX_TOOL = "codex";

/**
 * Model names and effort values come from configuration and become argv, so
 * they are held to a narrow shape: no leading `-` (it would read as a flag), no
 * whitespace, no control or shell characters. A model name is one or more such
 * segments joined by `/`.
 */
const CLI_MODEL_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._:@+[\]-]*$/;
const CLI_EFFORT_VALUE = /^[A-Za-z][A-Za-z0-9_-]*$/;

/**
 * Pi has no login check to run and takes any provider it has credentials for,
 * API keys included. Only the providers listed here are started: the ones the
 * owner has signed in to with a subscription account.
 */
function getPiSubscriptionProviders(): string[] {
  return getEnvString(
    "CLI_PI_SUBSCRIPTION_PROVIDERS",
    DEFAULT_CLI_PI_SUBSCRIPTION_PROVIDERS
  )!
    .split(",")
    .map((provider) => provider.trim())
    .filter(Boolean);
}

/** Messages here are fixed: a refused value is never repeated. */
export function parseCliModel(model: string): { tool: CliTool; model: string } {
  const [prefix, tool = "", ...rest] = model.split("/");
  if (prefix === "cli" && tool === UNSUPPORTED_CODEX_TOOL) {
    throw new CliProviderError(
      "config",
      "CLI provider: the direct Codex CLI is not supported; use cli/pi/openai-codex/<model>"
    );
  }
  if (prefix !== "cli" || rest.length === 0) {
    throw new CliProviderError(
      "config",
      "CLI provider: the model must be cli/<tool>/<model>"
    );
  }
  if (!isCliTool(tool)) {
    throw new CliProviderError(
      "config",
      `CLI provider: unknown tool (expected ${Object.keys(CLI_TOOLS).join(", ")})`
    );
  }
  if (tool === "pi" && rest.length < 2) {
    throw new CliProviderError(
      "config",
      "CLI provider: a pi model must be cli/pi/<pi-provider>/<model>"
    );
  }
  if (!rest.every((segment) => CLI_MODEL_SEGMENT.test(segment))) {
    throw new CliProviderError(
      "config",
      "CLI provider: the model name may only use letters, digits and . _ : @ + [ ] -, each /-separated part starting with a letter or digit"
    );
  }
  if (tool === "pi" && !getPiSubscriptionProviders().includes(rest[0]!)) {
    throw new CliProviderError(
      "config",
      "CLI provider: this pi provider is not listed in CLI_PI_SUBSCRIPTION_PROVIDERS, so it may bill an API key"
    );
  }
  return { tool, model: rest.join("/") };
}

function assertCliEffort(effort: ReasoningEffort | undefined): void {
  if (effort !== undefined && !CLI_EFFORT_VALUE.test(effort)) {
    throw new CliProviderError(
      "config",
      "CLI provider: the reasoning effort must be a single word"
    );
  }
}

/** The only environment variables a CLI gets. There is no way to add to it. */
const CLI_ENV_NAMES = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TERM",
] as const;

/** Removed setting that let any variable, credentials included, reach the CLI. */
const REMOVED_ENV_PASSTHROUGH_SETTING = "CLI_ENV_PASSTHROUGH";

/** A leftover passthrough list is refused, so a stale setup is noticed. */
function assertNoEnvPassthrough(): void {
  if (process.env[REMOVED_ENV_PASSTHROUGH_SETTING] !== undefined) {
    throw new CliProviderError(
      "config",
      `CLI provider: ${REMOVED_ENV_PASSTHROUGH_SETTING} is no longer supported; remove it (the CLI gets a fixed list of environment variables)`
    );
  }
}

function buildCliEnv(): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const name of CLI_ENV_NAMES) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  // Next's types require NODE_ENV on ProcessEnv; the child must not get one.
  return env as NodeJS.ProcessEnv;
}

function abortError(): DOMException {
  return new DOMException("The operation was aborted", "AbortError");
}

function notInstalledError(tool: CliTool): CliProviderError {
  return new CliProviderError(
    "not_installed",
    `CLI provider (${tool}): binary not found; set ${CLI_TOOLS[tool].binEnv}`
  );
}

/** Throw when the process never started or the caller cancelled it. */
function assertProcessStarted(tool: CliTool, result: CliProcessResult): void {
  if (result.spawnError) {
    if (result.spawnError.code === "ENOENT") throw notInstalledError(tool);
    throw new CliProviderError(
      "failed",
      `CLI provider (${tool}): could not start (${result.spawnError.code ?? "unknown"})`
    );
  }
  if (result.aborted) throw abortError();
}

function timeoutError(tool: CliTool, timeoutMs: number): CliProviderError {
  return new CliProviderError(
    "timeout",
    `CLI provider (${tool}): timed out after ${timeoutMs}ms`
  );
}

/**
 * Compile CLI_USAGE_LIMIT_PATTERNS. Called before anything is spawned, so a bad
 * value is a configuration error up front instead of a crash while a failure
 * is being classified.
 */
function compileUsageLimitPatterns(): RegExp[] {
  const sources = getEnvString(
    "CLI_USAGE_LIMIT_PATTERNS",
    DEFAULT_CLI_USAGE_LIMIT_PATTERNS
  )!
    .split(",")
    .map((source) => source.trim())
    .filter(Boolean);
  const invalid = new CliProviderError(
    "config",
    "CLI provider: CLI_USAGE_LIMIT_PATTERNS must be a comma-separated list of valid regular expressions"
  );
  if (sources.length === 0) throw invalid;
  try {
    return sources.map((source) => new RegExp(source, "i"));
  } catch {
    throw invalid;
  }
}

/**
 * A CLI rejecting one of our flags. It only picks which fixed description is
 * used: the line may be an echoed prompt line, so it is never repeated.
 */
const CLI_FLAG_ERROR_LINE =
  /^(error: option |(error: )?(unknown|unrecognized|unexpected|invalid) (option|argument|flag)\b)/im;

/** Facts about a finished process that are safe in a message or a log line. */
function describeProcess(result: CliProcessResult): string {
  const ending = result.killedBy
    ? `signal ${result.killedBy}`
    : `exit ${result.exitCode}`;
  return `${ending}; stdout ${result.stdoutBytes} bytes, stderr ${result.stderrBytes} bytes`;
}

/** HTTP statuses a tool reports for a rejected login and for a limit. */
const AUTH_HTTP_STATUSES = new Set([401, 403]);
const USAGE_LIMIT_HTTP_STATUSES = new Set([429]);

function usageLimitError(tool: CliTool): CliProviderError {
  return new CliProviderError(
    "usage_limit",
    `CLI provider (${tool}): usage limit reached`
  );
}

/**
 * Name the failure of a run that was not a complete success. What this
 * provider knows for certain comes first, free text last:
 *
 * 1. our own timeout (a caller abort was already thrown as AbortError);
 * 2. output past the limit;
 * 3. a prompt that was not delivered;
 * 4. when stdout is the tool's JSON: the HTTP status it reported, then the
 *    usage-limit patterns on the tool's own error message and nothing else;
 * 5. when stdout is not the tool's JSON: the usage-limit patterns on stderr.
 *
 * So wording, which may be an echoed prompt, cannot override a status code, a
 * timeout or an abort, and stdout that failed to parse is never searched.
 * Nothing read here is copied into the message.
 */
function classifyFailure(
  tool: CliTool,
  result: CliProcessResult,
  outcome: CliOutcome,
  timeoutMs: number,
  usageLimitPatterns: RegExp[]
): CliProviderError {
  if (result.timedOut) return timeoutError(tool, timeoutMs);
  if (result.overflowed) {
    return new CliProviderError(
      "bad_output",
      `CLI provider (${tool}): printed more than ${getCliMaxOutputBytes()} bytes of output (CLI_MAX_OUTPUT_BYTES)`
    );
  }
  if (!result.stdinDelivered) {
    return new CliProviderError(
      "failed",
      `CLI provider (${tool}): the CLI did not take the whole prompt (${describeProcess(result)})`
    );
  }

  // `Warning:` lines are harmless and may mention limits.
  const stderr = result.stderr.replace(/^Warning:.*$/gm, "");
  const mentionsUsageLimit = (text: string): boolean =>
    usageLimitPatterns.some((pattern) => pattern.test(text));
  if (outcome.status === "rejected") {
    const { apiStatus, errorMessage } = outcome;
    if (apiStatus !== undefined && AUTH_HTTP_STATUSES.has(apiStatus)) {
      return new CliProviderError(
        "auth",
        `CLI provider (${tool}): login rejected`
      );
    }
    if (apiStatus !== undefined && USAGE_LIMIT_HTTP_STATUSES.has(apiStatus)) {
      return usageLimitError(tool);
    }
    if (mentionsUsageLimit(errorMessage)) return usageLimitError(tool);
  } else if (outcome.status === "unparsed" && mentionsUsageLimit(stderr)) {
    return usageLimitError(tool);
  }

  if (result.exitCode === 0 && result.killedBy === null) {
    // Reached only with output that is not a complete success.
    return new CliProviderError(
      "bad_output",
      `CLI provider (${tool}): unusable output (${describeProcess(result)})`
    );
  }
  const rejectedFlag = !result.stdout.trim() && CLI_FLAG_ERROR_LINE.test(stderr);
  return new CliProviderError(
    "failed",
    `CLI provider (${tool}): ${
      rejectedFlag ? "the CLI rejected a command-line option" : "run failed"
    } (${describeProcess(result)})`
  );
}

type LoginProcessInput = Pick<
  CliProcessInput,
  | "bin"
  | "cwd"
  | "env"
  | "signal"
  | "killGraceMs"
  | "maxOutputBytes"
  | "treeSnapshotTimeoutMs"
>;

/**
 * Run the tool's login check, when it has one, and refuse anything that is not
 * a subscription login. Nothing is remembered between calls: the check runs
 * before every model run, with the binary and environment that run will use,
 * so a changed login, HOME or PATH is always seen.
 */
async function assertSubscriptionLogin(
  tool: CliTool,
  processInput: LoginProcessInput
): Promise<void> {
  const { login } = CLI_TOOLS[tool];
  if (!login) return;
  const timeoutMs = getCliAuthCheckTimeoutMs();
  const result = await runCliProcess({
    ...processInput,
    args: login.args,
    stdin: "",
    timeoutMs,
  });
  assertProcessStarted(tool, result);
  if (result.timedOut) throw timeoutError(tool, timeoutMs);
  if (!login.isSubscription(result)) {
    throw new CliProviderError(
      "auth",
      `CLI provider (${tool}): not logged in with a subscription login`
    );
  }
}

function formatCliPrompt(
  messages: ChatMessage[],
  systemPrompt: string
): string {
  return [{ role: "system", content: systemPrompt }, ...messages]
    .map(({ role, content }) => `<${role}>\n${content}\n</${role}>\n`)
    .join("\n");
}

function assertCliAllowed(): void {
  if (
    process.env.CLI_PROVIDERS_ENABLED !== "true" ||
    isProductionLikeDeploy()
  ) {
    throw new CliProviderError(
      "blocked",
      "CLI provider: blocked; it needs CLI_PROVIDERS_ENABLED=true and never runs on a production-like deploy"
    );
  }
}

/**
 * Run one completion through a local CLI. `options.model` is the full
 * `cli/<tool>/<model>` string. Temperature and max tokens have no CLI flag.
 */
export async function callCli(
  messages: ChatMessage[],
  systemPrompt: string,
  options: ChatOptions = {}
): Promise<ChatResponse> {
  assertCliAllowed();
  assertNoEnvPassthrough();
  const { model: requestedModel, reasoningEffort, signal } = options;
  if (!requestedModel) throw new Error("model is required for callCli");
  const { tool, model } = parseCliModel(requestedModel);
  assertCliEffort(reasoningEffort);
  const usageLimitPatterns = compileUsageLimitPatterns();
  if (signal?.aborted) throw abortError();

  const adapter = CLI_TOOLS[tool];
  const env = buildCliEnv();
  // Resolved once: the login check and the model run start the same file.
  const bin = await resolveCliBinary(
    getEnvString(adapter.binEnv, adapter.defaultBin)!,
    env.PATH
  );
  if (bin === undefined) throw notInstalledError(tool);
  const fixedSystemPrompt = getEnvString(
    "CLI_FIXED_SYSTEM_PROMPT",
    DEFAULT_CLI_FIXED_SYSTEM_PROMPT
  )!;
  const cwd = await mkdtemp(path.join(tmpdir(), "cli-provider-"));
  try {
    // The caller may have aborted while the directory was being made.
    if (signal?.aborted) throw abortError();
    const processInput = {
      bin,
      cwd,
      env,
      signal,
      killGraceMs: getCliKillGraceMs(),
      maxOutputBytes: getCliMaxOutputBytes(),
      treeSnapshotTimeoutMs: getCliTreeSnapshotTimeoutMs(),
    };
    await assertSubscriptionLogin(tool, processInput);
    // The caller may have aborted while the login check was finishing.
    if (signal?.aborted) throw abortError();

    const timeoutMs = getCliTimeoutMs();
    const result = await runCliProcess({
      ...processInput,
      args: adapter.args(model, reasoningEffort, fixedSystemPrompt),
      stdin: formatCliPrompt(messages, systemPrompt),
      timeoutMs,
    });
    assertProcessStarted(tool, result);

    const outcome = adapter.parse(result.stdout);
    // A reply is returned only when everything a complete run shows was seen:
    // the whole prompt went in, the CLI exited 0 by itself within its time and
    // output limits, and its output is a complete success by its own shape.
    if (
      outcome.status !== "success" ||
      !result.stdinDelivered ||
      result.exitCode !== 0 ||
      result.killedBy !== null ||
      result.timedOut ||
      result.overflowed
    ) {
      throw classifyFailure(
        tool,
        result,
        outcome,
        timeoutMs,
        usageLimitPatterns
      );
    }
    const { promptTokens, completionTokens } = outcome.usage;
    return {
      content: outcome.content,
      usage: {
        ...outcome.usage,
        totalTokens: promptTokens + completionTokens,
      },
      model: requestedModel,
      finishReason: outcome.finishReason,
      ...optionalNumber("costUsd", outcome.costUsd),
    };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
