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
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
  isRecord,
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
const DEFAULT_CLI_PS_BIN = "/bin/ps";
const DEFAULT_CLI_DIAGNOSTIC_MAX_CHARS = 300;
/**
 * The default usage-limit patterns. Each must match a tool's whole one-line
 * message, for example Claude Code's
 * `You've hit your 5-hour limit · resets 3:20am (Europe/Lisbon)` and Pi's
 * `You have hit your ChatGPT usage limit (plus plan). Try again in ~120 min.`
 * They name the shape of every part, so text added to a message is not taken
 * for part of it. A literal comma is written `\x2c`: a comma ends a pattern.
 */
const HIT_LIMIT_PATTERN =
  "(?:error: )?(?:you(?:['’]ve| have) )?(?:hit|reached) your [a-z0-9'’ -]{1,40} limit";
const PLAN_PATTERN = "(?: \\([a-z0-9 ]{1,30}\\))?";
/** `3:20am (Europe/Lisbon)`, `5pm`, `Jan 3, 9am (Europe/Lisbon)`, `Monday at 15:00`. */
const RESET_TIME_PATTERN =
  "(?:[a-z]{3,9}\\.?(?: \\d{1,2})?(?:\\x2c)? (?:at )?)?\\d{1,2}(?::\\d{2})? ?(?:am|pm)?(?: \\([a-z0-9_/+:-]{1,40}\\))?";
const DEFAULT_CLI_USAGE_LIMIT_PATTERNS = [
  `${HIT_LIMIT_PATTERN}${PLAN_PATTERN}\\.?`,
  `${HIT_LIMIT_PATTERN} [·∙|] resets ${RESET_TIME_PATTERN}`,
  `${HIT_LIMIT_PATTERN}${PLAN_PATTERN}\\. try again in ~?\\d{1,6} ?(?:s|sec|seconds?|min|mins|minutes?|h|hours?)\\.?`,
  "(?:error: )?(?:claude(?: ai)? )?usage limit(?: reached| exceeded)?\\.?(?:\\|\\d{1,12})?",
  "(?:error: )?(?:you(?:['’]re| are) )?out of usage\\.?",
  "(?:error: )?rate limit(?: reached| exceeded)?\\.?",
  "(?:error: )?quota(?: exceeded| exhausted)?\\.?",
].join(",");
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

/**
 * The `ps` that lists processes when a run has to be killed. Absolute, so it
 * is never looked up on a PATH that something else could have changed.
 */
function getCliPsBin(): string {
  const bin = getEnvString("CLI_PS_BIN", DEFAULT_CLI_PS_BIN)!;
  if (!path.isAbsolute(bin)) {
    throw new CliProviderError(
      "config",
      "CLI provider: CLI_PS_BIN must be an absolute path"
    );
  }
  return bin;
}

/** Longest text that is still read as a tool's one-line diagnostic. */
function getCliDiagnosticMaxChars(): number {
  return Math.max(
    1,
    getEnvNumber("CLI_DIAGNOSTIC_MAX_CHARS", DEFAULT_CLI_DIAGNOSTIC_MAX_CHARS)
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
 * Pi takes any provider it has credentials for, API keys included. Only the
 * providers listed here are considered at all: the ones the owner has signed
 * in to with a subscription account. See assertPiSubscriptionLogin for the
 * proof each call then needs.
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

/** Splits the pattern list; the comma of a `{m,n}` quantifier is not a separator. */
const USAGE_LIMIT_PATTERN_SEPARATOR = /,(?!\d*\})/;

/**
 * True when a regular expression source repeats without an upper bound:
 * `*`, `+` or `{m,}` outside a character class and not escaped.
 */
function hasUnboundedRepetition(source: string): boolean {
  let inCharacterClass = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === "\\") {
      index += 1;
    } else if (inCharacterClass) {
      inCharacterClass = char !== "]";
    } else if (char === "[") {
      inCharacterClass = true;
    } else if (
      char === "*" ||
      char === "+" ||
      (char === "{" && /^\{\d+,\}/.test(source.slice(index)))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Compile CLI_USAGE_LIMIT_PATTERNS. Called before anything is spawned, so a bad
 * value is a configuration error up front instead of a crash while a failure
 * is being classified.
 *
 * Every pattern is anchored at both ends: it has to match a whole diagnostic
 * and is never searched for inside longer text. Each must compile by itself,
 * so one cannot close the anchoring group, and none may repeat without bound.
 */
function compileUsageLimitPatterns(): RegExp[] {
  const sources = getEnvString(
    "CLI_USAGE_LIMIT_PATTERNS",
    DEFAULT_CLI_USAGE_LIMIT_PATTERNS
  )!
    .split(USAGE_LIMIT_PATTERN_SEPARATOR)
    .map((source) => source.trim())
    .filter(Boolean);
  const invalid = new CliProviderError(
    "config",
    "CLI provider: CLI_USAGE_LIMIT_PATTERNS must be a comma-separated list of valid regular expressions"
  );
  if (sources.length === 0) throw invalid;
  let patterns: RegExp[];
  try {
    patterns = sources.map((source) => {
      new RegExp(source);
      return new RegExp(`^(?:${source})$`, "i");
    });
  } catch {
    throw invalid;
  }
  if (sources.some(hasUnboundedRepetition)) {
    throw new CliProviderError(
      "config",
      "CLI provider: CLI_USAGE_LIMIT_PATTERNS may only repeat with bounds ({m,n} or ?), never with *, + or {m,}"
    );
  }
  return patterns;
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

/** Lower case, every run of whitespace as one space: how an echo is spotted. */
function normalizeForComparison(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/** What a failure is classified against, beyond the process and its output. */
interface ClassificationInput {
  timeoutMs: number;
  usageLimitPatterns: RegExp[];
  /** Everything sent to the CLI that it could repeat: stdin and the fixed argument. */
  sentTexts: string[];
}

/**
 * True when `text` is a usage-limit diagnostic: a short, complete message of
 * the tool's own. All three must hold after trimming:
 *
 * 1. it is not empty and at most CLI_DIAGNOSTIC_MAX_CHARS long;
 * 2. it does not occur in anything that was sent to the CLI, compared without
 *    regard to case or the amount of whitespace, so an echoed prompt line is
 *    never a diagnostic, however much it reads like one;
 * 3. a configured pattern matches all of it.
 */
function isUsageLimitDiagnostic(
  text: string,
  { usageLimitPatterns, sentTexts }: ClassificationInput
): boolean {
  const diagnostic = text.trim();
  if (
    diagnostic.length === 0 ||
    diagnostic.length > getCliDiagnosticMaxChars()
  ) {
    return false;
  }
  const echoed = normalizeForComparison(diagnostic);
  if (sentTexts.some((sent) => normalizeForComparison(sent).includes(echoed))) {
    return false;
  }
  return usageLimitPatterns.some((pattern) => pattern.test(diagnostic));
}

/**
 * Name the failure of a run that was not a complete success. The structural
 * facts come first:
 *
 * 1. our own timeout (a caller abort was already thrown as AbortError);
 * 2. output past the limit;
 * 3. a prompt that was not delivered.
 *
 * After those, a failure is `auth` or `usage_limit` from exactly two sources:
 *
 * 4. the HTTP status the tool reported (401 and 403, 429);
 * 5. a usage-limit diagnostic (see isUsageLimitDiagnostic): the tool's own
 *    error field when stdout is the tool's JSON, otherwise stderr as a whole.
 *
 * Everything else is `failed` or `bad_output`. No pattern is ever searched for
 * inside longer text, stdout that failed to parse is never read, and nothing
 * read here is copied into the message.
 */
function classifyFailure(
  tool: CliTool,
  result: CliProcessResult,
  outcome: CliOutcome,
  input: ClassificationInput
): CliProviderError {
  if (result.timedOut) return timeoutError(tool, input.timeoutMs);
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
    if (isUsageLimitDiagnostic(errorMessage, input)) {
      return usageLimitError(tool);
    }
  } else if (
    outcome.status === "unparsed" &&
    isUsageLimitDiagnostic(result.stderr, input)
  ) {
    return usageLimitError(tool);
  }

  if (result.exitCode === 0 && result.killedBy === null) {
    // Reached only with output that is not a complete success.
    return new CliProviderError(
      "bad_output",
      `CLI provider (${tool}): unusable output (${describeProcess(result)})`
    );
  }
  const rejectedFlag =
    !result.stdout.trim() && CLI_FLAG_ERROR_LINE.test(result.stderr);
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
  | "processListBin"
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

/** Where Pi keeps its credentials and model configuration, below HOME. */
const PI_AGENT_DIR = [".pi", "agent"];
const PI_AUTH_FILE = "auth.json";
const PI_MODELS_FILE = "models.json";
/** The `type` Pi stores for a login made with `/login`, as against `api_key`. */
const PI_SUBSCRIPTION_CREDENTIAL_TYPE = "oauth";

type JsonFile =
  | { status: "missing" }
  | { status: "unreadable" }
  | { status: "read"; value: unknown };

async function readJsonFile(file: string): Promise<JsonFile> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return isRecord(error) && error.code === "ENOENT"
      ? { status: "missing" }
      : { status: "unreadable" };
  }
  try {
    return { status: "read", value: JSON.parse(text) };
  } catch {
    return { status: "unreadable" };
  }
}

/** True when Pi's credential file holds a `/login` credential for the provider. */
async function hasPiOauthCredential(
  agentDir: string,
  piProvider: string
): Promise<boolean> {
  const auth = await readJsonFile(path.join(agentDir, PI_AUTH_FILE));
  if (auth.status !== "read" || !isRecord(auth.value)) return false;
  if (!Object.hasOwn(auth.value, piProvider)) return false;
  const credential = auth.value[piProvider];
  // Only `type` is read. Nothing else in this file is looked at or kept.
  return (
    isRecord(credential) && credential.type === PI_SUBSCRIPTION_CREDENTIAL_TYPE
  );
}

/**
 * True when Pi's models.json cannot send the provider's calls anywhere but to
 * its subscription: the file is absent, or it gives the provider neither an
 * `apiKey` nor a `baseUrl`. A file that cannot be read as what Pi documents
 * proves nothing, so it does not pass.
 */
async function piModelsFileKeepsSubscription(
  agentDir: string,
  piProvider: string
): Promise<boolean> {
  const models = await readJsonFile(path.join(agentDir, PI_MODELS_FILE));
  if (models.status === "missing") return true;
  if (models.status !== "read" || !isRecord(models.value)) return false;
  const { providers } = models.value;
  if (providers === undefined) return true;
  if (!isRecord(providers)) return false;
  if (!Object.hasOwn(providers, piProvider)) return true;
  const provider = providers[piProvider];
  return (
    isRecord(provider) &&
    !Object.hasOwn(provider, "apiKey") &&
    !Object.hasOwn(provider, "baseUrl")
  );
}

/**
 * Pi has no login check to run, and takes whatever credential it finds for a
 * provider: a subscription login, a stored API key, or a key and endpoint from
 * models.json. So before Pi is started its own files, under the HOME it will
 * get, must show a subscription login for the provider and nothing that
 * replaces it. Every way of failing gives the same fixed message.
 */
async function assertPiSubscriptionLogin(
  piProvider: string,
  home: string | undefined
): Promise<void> {
  const agentDir = home ? path.join(home, ...PI_AGENT_DIR) : undefined;
  if (
    agentDir === undefined ||
    !(await hasPiOauthCredential(agentDir, piProvider)) ||
    !(await piModelsFileKeepsSubscription(agentDir, piProvider))
  ) {
    throw new CliProviderError(
      "config",
      `CLI provider (pi): cannot confirm a subscription login for the pi provider ${piProvider}; sign in with pi's /login on a subscription, and keep apiKey and baseUrl for it out of pi's models.json`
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
 * Remove a call's temporary directory. A directory that stays behind may hold
 * what the CLI wrote there, so failing to remove it fails the call, whatever
 * the run itself came to. The message is fixed: the system's error names the
 * path, and neither goes into it.
 */
async function removeTempDirectory(
  tool: CliTool,
  directory: string
): Promise<void> {
  try {
    await rm(directory, { recursive: true, force: true });
  } catch {
    throw new CliProviderError(
      "failed",
      `CLI provider (${tool}): could not remove its temporary directory`
    );
  }
}

/**
 * Variables that hosting platforms and CI runners set. With any of them set to
 * a non-empty value this is not the owner's own machine, and a subscription
 * login must not be used there. CLI_EXTRA_HOSTED_ENV_MARKERS can add names;
 * nothing can take one of these away.
 */
const HOSTED_ENV_MARKERS = [
  "CI",
  "GITHUB_ACTIONS",
  "VERCEL",
  "VERCEL_ENV",
  "RAILWAY_ENVIRONMENT",
  "RAILWAY_PROJECT_ID",
  "RENDER",
  "FLY_APP_NAME",
  "K_SERVICE",
  "AWS_LAMBDA_FUNCTION_NAME",
  "DYNO",
  "NETLIFY",
  "CODESPACES",
] as const;

function getHostedEnvMarkers(): string[] {
  const extra = (getEnvString("CLI_EXTRA_HOSTED_ENV_MARKERS", "") ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  return [...HOSTED_ENV_MARKERS, ...extra];
}

/** The message names the variable, never its value. */
function assertNotHosted(): void {
  const marker = getHostedEnvMarkers().find((name) => process.env[name]);
  if (marker !== undefined) {
    throw new CliProviderError(
      "config",
      `CLI provider: refused on a hosted or CI machine (${marker} is set); it runs on the owner's own machine only`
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
  assertNotHosted();
  assertNoEnvPassthrough();
  const { model: requestedModel, reasoningEffort, signal } = options;
  if (!requestedModel) throw new Error("model is required for callCli");
  const { tool, model } = parseCliModel(requestedModel);
  assertCliEffort(reasoningEffort);
  const usageLimitPatterns = compileUsageLimitPatterns();
  const processListBin = getCliPsBin();
  if (signal?.aborted) throw abortError();

  const adapter = CLI_TOOLS[tool];
  const env = buildCliEnv();
  // A pi model is `<pi-provider>/<model>`; parseCliModel has checked its shape.
  if (tool === "pi") {
    await assertPiSubscriptionLogin(model.split("/")[0]!, env.HOME);
    if (signal?.aborted) throw abortError();
  }
  // Resolved once, to its real path: the login check and the model run start
  // the same file.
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
      processListBin,
    };
    await assertSubscriptionLogin(tool, processInput);
    // The caller may have aborted while the login check was finishing.
    if (signal?.aborted) throw abortError();

    const timeoutMs = getCliTimeoutMs();
    const stdin = formatCliPrompt(messages, systemPrompt);
    const result = await runCliProcess({
      ...processInput,
      args: adapter.args(model, reasoningEffort, fixedSystemPrompt),
      stdin,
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
      throw classifyFailure(tool, result, outcome, {
        timeoutMs,
        usageLimitPatterns,
        sentTexts: [stdin, fixedSystemPrompt],
      });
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
      ...optionalNumber("durationMs", outcome.durationMs),
    };
  } finally {
    await removeTempDirectory(tool, cwd);
  }
}
