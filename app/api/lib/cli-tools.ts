/**
 * Per-tool knowledge for the `cli` provider: the fixed argv each CLI is started
 * with and how its stdout is read. Nothing here spawns a process.
 */
import type { ReasoningEffort } from "../../../lib/env";

export type CliTool = "claude" | "pi" | "cursor";

export interface CliUsage {
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens?: number;
}

/**
 * What a tool's stdout says happened. `success` needs the whole output to parse
 * and the tool's own success marker; `unparsed` covers malformed, truncated and
 * unfinished output. `errorText` is for classification only.
 */
export type CliOutcome =
  | { status: "success"; content: string; usage: CliUsage; costUsd?: number }
  | { status: "error"; errorText: string; apiStatus?: number }
  | { status: "unparsed" };

/** The part of a finished login-check process that decides the login kind. */
export interface CliLoginStatus {
  exitCode: number | null;
  stdout: string;
}

export interface CliToolAdapter {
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
    isSubscription(status: CliLoginStatus): boolean;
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

export function optionalNumber<K extends string>(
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

export const CLI_TOOLS: Record<CliTool, CliToolAdapter> = {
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

export function isCliTool(value: string): value is CliTool {
  return Object.prototype.hasOwnProperty.call(CLI_TOOLS, value);
}
