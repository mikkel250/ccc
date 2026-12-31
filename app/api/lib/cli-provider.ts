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
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  getEnvNumber,
  getEnvString,
  type ReasoningEffort,
} from "../../../lib/env";
import { isProductionLikeDeploy } from "./tailor-auth";
import type { ChatMessage, ChatOptions, ChatResponse } from "./llm";

export type CliTool = "claude" | "pi" | "cursor";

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
const DEFAULT_CLI_AUTH_CHECK_TTL_MS = 600_000;
const DEFAULT_CLI_USAGE_LIMIT_PATTERNS =
  "hit your .* limit,usage limit,out of usage,rate limit,quota";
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
 * Deadline `chat()` applies to a cli call. It sits above the provider's own
 * timers so a slow run is reported with kind `timeout` after its process has
 * been killed, rather than cut off by the generic LLM deadline.
 */
export function getCliCallDeadlineMs(): number {
  return (
    getCliAuthCheckTimeoutMs() + getCliTimeoutMs() + 2 * getCliKillGraceMs()
  );
}

interface CliUsage {
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens?: number;
}

/**
 * What a tool's stdout says happened. `success` needs the whole output to parse
 * and the tool's own success marker; `unparsed` covers malformed, truncated and
 * unfinished output. `errorText` is for classification only.
 */
type CliOutcome =
  | { status: "success"; content: string; usage: CliUsage; costUsd?: number }
  | { status: "error"; errorText: string; apiStatus?: number }
  | { status: "unparsed" };

interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  /** Signal that ended the process, when it did not exit by itself. */
  killedBy: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: NodeJS.ErrnoException;
}

interface CliToolAdapter {
  binEnv: string;
  defaultBin: string;
  args(
    model: string,
    effort: ReasoningEffort | undefined,
    fixedSystemPrompt: string
  ): string[];
  parse(stdout: string): CliOutcome;
  login?: {
    args: string[];
    isSubscription(result: ProcessResult): boolean;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(raw: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Split a JSONL stream. `malformed` is set when any line is not a JSON object,
 * which is how a cut-off record shows up.
 */
function parseJsonLines(raw: string): {
  records: Record<string, unknown>[];
  malformed: boolean;
} {
  const lines = raw.split("\n").filter((line) => line.trim() !== "");
  const records = lines.map(parseJsonRecord).filter(isRecord);
  return { records, malformed: records.length !== lines.length };
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asCount(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

function optionalNumber<K extends string>(
  key: K,
  value: unknown
): Partial<Record<K, number>> {
  return (typeof value === "number" ? { [key]: value } : {}) as Partial<
    Record<K, number>
  >;
}

function success(
  content: unknown,
  usage: CliUsage,
  costUsd?: unknown
): CliOutcome {
  if (typeof content !== "string" || content.length === 0) {
    return { status: "unparsed" };
  }
  return {
    status: "success",
    content,
    usage,
    ...optionalNumber("costUsd", costUsd),
  };
}

function parseClaudeOutput(stdout: string): CliOutcome {
  const body = parseJsonRecord(stdout);
  if (!body || typeof body.is_error !== "boolean") {
    return { status: "unparsed" };
  }
  // A failed call can still say `subtype: "success"`, so only is_error counts.
  if (body.is_error) {
    return {
      status: "error",
      errorText: `${asString(body.result)} ${asString(body.subtype)}`,
      ...optionalNumber("apiStatus", body.api_error_status),
    };
  }
  const usage = asRecord(body.usage);
  return success(
    body.result,
    {
      promptTokens:
        asCount(usage.input_tokens) +
        asCount(usage.cache_read_input_tokens) +
        asCount(usage.cache_creation_input_tokens),
      completionTokens: asCount(usage.output_tokens),
      ...optionalNumber("cachedPromptTokens", usage.cache_read_input_tokens),
    },
    body.total_cost_usd
  );
}

/** Pi events that mean a run is still producing output. */
const PI_WORK_EVENT_TYPES = new Set([
  "agent_start",
  "turn_start",
  "message_start",
  "message_update",
  "message_end",
  "turn_end",
]);

function isPiWorkEvent(event: Record<string, unknown>): boolean {
  return PI_WORK_EVENT_TYPES.has(asString(event.type));
}

/** Error text Pi reports in an event, wherever that event type keeps it. */
function piReportedErrors(event: Record<string, unknown>): string[] {
  return [
    asRecord(event.message).errorMessage,
    event.errorMessage,
    event.finalError,
  ]
    .map(asString)
    .filter(Boolean);
}

/**
 * Pi's JSON mode exits 0 even when the model call failed, and an earlier
 * assistant message may precede the real answer. The answer is therefore read
 * only from the `turn_end` that directly precedes the closing `agent_end`.
 */
function parsePiOutput(stdout: string): CliOutcome {
  const { records: events, malformed } = parseJsonLines(stdout);
  const errorText = events.flatMap(piReportedErrors).join(" ");
  const unfinished: CliOutcome = errorText
    ? { status: "error", errorText }
    : { status: "unparsed" };

  const runEnd = events.findLastIndex((event) => event.type === "agent_end");
  if (malformed || runEnd === -1) return unfinished;
  if (
    events[runEnd]!.willRetry === true ||
    events.slice(runEnd + 1).some(isPiWorkEvent)
  ) {
    return unfinished;
  }
  if (
    events.some(
      (event) => event.type === "agent_settled" && event.aborted === true
    )
  ) {
    return { status: "error", errorText };
  }
  const turnEnd = events
    .slice(0, runEnd)
    .findLastIndex((event) => event.type === "turn_end");
  if (
    turnEnd === -1 ||
    events.slice(turnEnd + 1, runEnd).some(isPiWorkEvent)
  ) {
    return unfinished;
  }

  const message = asRecord(events[turnEnd]!.message);
  if (message.role !== "assistant") return unfinished;
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    return { status: "error", errorText };
  }
  if (message.stopReason !== "stop") return { status: "unparsed" };
  const parts = Array.isArray(message.content) ? message.content : [];
  const content = parts
    .map(asRecord)
    .filter((part) => part.type === "text")
    .map((part) => asString(part.text))
    .join("");
  const usage = asRecord(message.usage);
  return success(
    content,
    {
      promptTokens:
        asCount(usage.input) +
        asCount(usage.cacheRead) +
        asCount(usage.cacheWrite),
      completionTokens: asCount(usage.output),
      ...optionalNumber("cachedPromptTokens", usage.cacheRead),
    },
    asRecord(usage.cost).total
  );
}

function parseCursorOutput(stdout: string): CliOutcome {
  const body = parseJsonRecord(stdout);
  if (!body) return { status: "unparsed" };
  if (body.type === "error") {
    return { status: "error", errorText: asString(body.message) };
  }
  if (typeof body.is_error !== "boolean") return { status: "unparsed" };
  if (body.is_error) {
    return { status: "error", errorText: asString(body.result) };
  }
  const usage = asRecord(body.usage);
  return success(body.result, {
    promptTokens: asCount(usage.input_tokens),
    completionTokens: asCount(usage.output_tokens),
  });
}

const CLI_TOOLS: Record<CliTool, CliToolAdapter> = {
  claude: {
    binEnv: "CLI_CLAUDE_BIN",
    defaultBin: "claude",
    args: (model, effort, fixedSystemPrompt) => [
      "-p",
      "--output-format",
      "json",
      "--model",
      model,
      "--tools",
      "",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--no-session-persistence",
      "--setting-sources",
      "",
      "--system-prompt",
      fixedSystemPrompt,
      ...(effort ? ["--effort", effort] : []),
    ],
    parse: parseClaudeOutput,
    login: {
      args: ["auth", "status"],
      isSubscription: (result) => {
        const status = parseJsonRecord(result.stdout);
        return (
          result.exitCode === 0 &&
          status?.loggedIn === true &&
          status.authMethod === "claude.ai"
        );
      },
    },
  },
  pi: {
    binEnv: "CLI_PI_BIN",
    defaultBin: "pi",
    args: (model, effort, fixedSystemPrompt) => [
      "-p",
      "--no-tools",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-context-files",
      "--no-mcp",
      "--no-session",
      "--mode",
      "json",
      "--model",
      model,
      // Pi spells "no reasoning" as `off`.
      ...(effort ? ["--thinking", effort === "none" ? "off" : effort] : []),
      "--system-prompt",
      fixedSystemPrompt,
    ],
    parse: parsePiOutput,
  },
  cursor: {
    binEnv: "CLI_CURSOR_BIN",
    defaultBin: "agent",
    // Cursor has no effort flag; the model name carries it.
    args: (model, _effort, fixedSystemPrompt) => [
      "-p",
      "--output-format",
      "json",
      "--model",
      model,
      "--tools",
      "",
      "--disable-web-search",
      "--no-memory",
      "--no-subagents",
      "--no-plan",
      "--system-prompt-override",
      fixedSystemPrompt,
    ],
    parse: parseCursorOutput,
  },
};

/** Named so the refusal can point at the supported route instead of "unknown tool". */
const UNSUPPORTED_CODEX_TOOL = "codex";

function isCliTool(value: string): value is CliTool {
  return Object.prototype.hasOwnProperty.call(CLI_TOOLS, value);
}

/**
 * Model names and effort values come from configuration and become argv, so
 * they are held to a narrow shape: no leading `-` (it would read as a flag), no
 * whitespace, no control or shell characters. A model name is one or more such
 * segments joined by `/`.
 */
const CLI_MODEL_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._:@+[\]-]*$/;
const CLI_EFFORT_VALUE = /^[A-Za-z][A-Za-z0-9_-]*$/;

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

const CLI_BASE_ENV_NAMES = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TERM",
];

/**
 * Never passed on, even when listed in CLI_ENV_PASSTHROUGH: a stray credential
 * or tool setting could switch a subscription run to paid usage.
 */
const CLI_DENIED_ENV_NAME = /(_API_KEY|_AUTH_TOKEN)$|^(CODEX|CLAUDE|CURSOR)_/i;

function buildCliEnv(): NodeJS.ProcessEnv {
  const listed = (getEnvString("CLI_ENV_PASSTHROUGH") ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  const env: Record<string, string> = {};
  for (const name of [...CLI_BASE_ENV_NAMES, ...listed]) {
    const value = process.env[name];
    if (value !== undefined && !CLI_DENIED_ENV_NAME.test(name)) {
      env[name] = value;
    }
  }
  // Next's types require NODE_ENV on ProcessEnv; the child must not get one.
  return env as NodeJS.ProcessEnv;
}

interface RunProcessInput {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: string;
  timeoutMs: number;
  signal: AbortSignal | undefined;
}

/** Process groups exist on POSIX only; elsewhere only the CLI itself is signalled. */
const HAS_PROCESS_GROUPS = process.platform !== "win32";

/**
 * Spawn without a shell and collect output. On POSIX the CLI leads its own
 * process group, so timeout or abort reaches everything it started: SIGTERM to
 * the group, then SIGKILL after the grace period.
 */
function runProcess(input: RunProcessInput): Promise<ProcessResult> {
  return new Promise((resolve) => {
    // An already-aborted signal never fires its listener, so check it here.
    if (input.signal?.aborted) {
      resolve({
        stdout: "",
        stderr: "",
        exitCode: null,
        killedBy: null,
        timedOut: false,
        aborted: true,
      });
      return;
    }
    const child = spawn(input.bin, input.args, {
      cwd: input.cwd,
      env: input.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      detached: HAS_PROCESS_GROUPS,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    let aborted = false;
    let terminating = false;
    let killTimer: NodeJS.Timeout | undefined;

    const signalProcessTree = (signal: NodeJS.Signals): void => {
      // No pid means the spawn itself failed.
      if (child.pid === undefined) return;
      if (!HAS_PROCESS_GROUPS) {
        child.kill(signal);
        return;
      }
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The group is already gone (or holds only an unreaped process).
        child.kill(signal);
      }
    };
    const terminate = (): void => {
      if (terminating) return;
      terminating = true;
      signalProcessTree("SIGTERM");
      killTimer = setTimeout(() => {
        signalProcessTree("SIGKILL");
        // A process that left the group can still hold the pipes open.
        child.stdout.destroy();
        child.stderr.destroy();
      }, getCliKillGraceMs());
    };
    const onAbort = (): void => {
      aborted = true;
      terminate();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, input.timeoutMs);
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (
      exitCode: number | null,
      killedBy: NodeJS.Signals | null,
      spawnError?: NodeJS.ErrnoException
    ): void => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      input.signal?.removeEventListener("abort", onAbort);
      // The CLI has gone; anything of its group that ignored SIGTERM goes now.
      if (terminating) signalProcessTree("SIGKILL");
      resolve({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        exitCode,
        killedBy,
        timedOut,
        aborted,
        spawnError,
      });
    };

    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error: NodeJS.ErrnoException) =>
      finish(null, null, error)
    );
    child.on("close", (exitCode, killedBy) => finish(exitCode, killedBy));
    // A CLI that exits without reading stdin must not crash this process.
    child.stdin.on("error", () => {});
    child.stdin.end(input.stdin);
  });
}

function abortError(): DOMException {
  return new DOMException("The operation was aborted", "AbortError");
}

/** Throw when the process never started or the caller cancelled it. */
function assertProcessStarted(tool: CliTool, result: ProcessResult): void {
  if (result.spawnError) {
    if (result.spawnError.code === "ENOENT") {
      throw new CliProviderError(
        "not_installed",
        `CLI provider (${tool}): binary not found; set ${CLI_TOOLS[tool].binEnv}`
      );
    }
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
function describeProcess(result: ProcessResult): string {
  const bytes = (text: string): number => Buffer.byteLength(text, "utf8");
  const ending = result.killedBy
    ? `signal ${result.killedBy}`
    : `exit ${result.exitCode}`;
  return `${ending}; stdout ${bytes(result.stdout)} bytes, stderr ${bytes(result.stderr)} bytes`;
}

/**
 * Name the failure of a run that did not exit 0 with complete, successful
 * output. Checked in order: usage limit, auth, timeout, bad output, other.
 * stdout and stderr are read here and never copied into the message.
 */
function classifyFailure(
  tool: CliTool,
  result: ProcessResult,
  outcome: CliOutcome,
  timeoutMs: number,
  usageLimitPatterns: RegExp[]
): CliProviderError {
  // `Warning:` lines are harmless and may mention limits.
  const stderr = result.stderr.replace(/^Warning:.*$/gm, "");
  const apiStatus = outcome.status === "error" ? outcome.apiStatus : undefined;
  // Raw stdout is searched only when it is plain text: JSON event streams echo
  // the prompt, which may itself mention a quota or a limit.
  let reported = "";
  if (outcome.status === "error") reported = outcome.errorText;
  else if (
    outcome.status === "unparsed" &&
    result.exitCode !== 0 &&
    !/^\s*\{/m.test(result.stdout)
  ) {
    reported = result.stdout;
  }

  const searched = `${reported}\n${stderr}`;
  if (
    apiStatus === 429 ||
    usageLimitPatterns.some((pattern) => pattern.test(searched))
  ) {
    return new CliProviderError(
      "usage_limit",
      `CLI provider (${tool}): usage limit reached`
    );
  }
  if (apiStatus === 401 || apiStatus === 403) {
    return new CliProviderError(
      "auth",
      `CLI provider (${tool}): login rejected`
    );
  }
  if (result.timedOut) return timeoutError(tool, timeoutMs);
  if (outcome.status === "unparsed" && result.exitCode === 0) {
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

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

/** Settle with `work`, or reject as soon as `signal` aborts. `work` keeps running. */
function untilAborted(
  work: Promise<void>,
  signal: AbortSignal | undefined
): Promise<void> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    void work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** One login check: in flight until `passedAt` is set. A failed one is dropped. */
interface LoginCheck {
  finished: Promise<void>;
  passedAt?: number;
}

/** Per tool and binary, so concurrent callers share a check instead of racing. */
const loginChecks = new Map<string, LoginCheck>();

function loginCheckKey(tool: CliTool, bin: string): string {
  return `${tool}:${bin}`;
}

type LoginProcessInput = Pick<RunProcessInput, "cwd" | "env" | "signal">;

async function runLoginCheck(
  tool: CliTool,
  bin: string,
  login: NonNullable<CliToolAdapter["login"]>,
  processInput: LoginProcessInput
): Promise<void> {
  const timeoutMs = getCliAuthCheckTimeoutMs();
  const result = await runProcess({
    ...processInput,
    bin,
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

async function assertSubscriptionLogin(
  tool: CliTool,
  bin: string,
  processInput: LoginProcessInput
): Promise<void> {
  const { login } = CLI_TOOLS[tool];
  if (!login) return;
  const { signal } = processInput;
  const ttlMs = getEnvNumber(
    "CLI_AUTH_CHECK_TTL_MS",
    DEFAULT_CLI_AUTH_CHECK_TTL_MS
  );
  const key = loginCheckKey(tool, bin);
  for (;;) {
    if (signal?.aborted) throw abortError();
    const current = loginChecks.get(key);
    const reusable =
      current !== undefined &&
      (current.passedAt === undefined || Date.now() - current.passedAt < ttlMs);
    if (reusable) {
      try {
        await untilAborted(current.finished, signal);
        return;
      } catch (error) {
        // The caller that started the shared check aborted it; check afresh.
        if (isAbortError(error) && !signal?.aborted) continue;
        throw error;
      }
    }

    const started: LoginCheck = {
      finished: runLoginCheck(tool, bin, login, processInput),
    };
    loginChecks.set(key, started);
    void started.finished.then(
      () => {
        started.passedAt = Date.now();
      },
      () => {
        if (loginChecks.get(key) === started) loginChecks.delete(key);
      }
    );
    // Awaited in full: the check runs in this caller's temp directory.
    await started.finished;
    return;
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
  const { model: requestedModel, reasoningEffort, signal } = options;
  if (!requestedModel) throw new Error("model is required for callCli");
  const { tool, model } = parseCliModel(requestedModel);
  assertCliEffort(reasoningEffort);
  const usageLimitPatterns = compileUsageLimitPatterns();
  if (signal?.aborted) throw abortError();

  const adapter = CLI_TOOLS[tool];
  const bin = getEnvString(adapter.binEnv, adapter.defaultBin)!;
  const fixedSystemPrompt = getEnvString(
    "CLI_FIXED_SYSTEM_PROMPT",
    DEFAULT_CLI_FIXED_SYSTEM_PROMPT
  )!;
  const cwd = await mkdtemp(path.join(tmpdir(), "cli-provider-"));
  try {
    // The caller may have aborted while the directory was being made.
    if (signal?.aborted) throw abortError();
    const processInput = { cwd, env: buildCliEnv(), signal };
    await assertSubscriptionLogin(tool, bin, processInput);
    // The caller may have aborted while the login check was finishing.
    if (signal?.aborted) throw abortError();

    const timeoutMs = getCliTimeoutMs();
    const result = await runProcess({
      ...processInput,
      bin,
      args: adapter.args(model, reasoningEffort, fixedSystemPrompt),
      stdin: formatCliPrompt(messages, systemPrompt),
      timeoutMs,
    });
    assertProcessStarted(tool, result);

    const outcome = adapter.parse(result.stdout);
    // Text is returned only from a run that exited 0 by itself.
    if (
      outcome.status !== "success" ||
      result.exitCode !== 0 ||
      result.timedOut
    ) {
      const failure = classifyFailure(
        tool,
        result,
        outcome,
        timeoutMs,
        usageLimitPatterns
      );
      // The login the check passed is no longer good; check again next time.
      if (failure.kind === "auth") loginChecks.delete(loginCheckKey(tool, bin));
      throw failure;
    }
    const { promptTokens, completionTokens } = outcome.usage;
    return {
      content: outcome.content,
      usage: {
        ...outcome.usage,
        totalTokens: promptTokens + completionTokens,
      },
      model: requestedModel,
      finishReason: "stop",
      ...optionalNumber("costUsd", outcome.costUsd),
    };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
