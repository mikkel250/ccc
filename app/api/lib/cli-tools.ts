/**
 * Per-tool knowledge for the `cli` provider: the fixed argv each CLI is started
 * with and how its stdout is read. Nothing here spawns a process.
 */
import type { ReasoningEffort } from "../../../lib/env";

export type CliTool = "claude";

export interface CliUsage {
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens?: number;
}

/**
 * What a tool's stdout says happened.
 *
 * - `success`: the output is complete by the tool's own documented shape.
 *   Anything short of that is one of the other two.
 * - `rejected`: stdout is the tool's JSON, but not a complete success.
 *   `errorMessage` is the tool's own error field ("" when it reported none)
 *   and `apiStatus` the HTTP status it reported. Neither holds reply text.
 * - `unparsed`: stdout is not the tool's JSON at all.
 */
export type CliOutcome =
  | {
      status: "success";
      content: string;
      /** `length` when the reply was cut off at the model's token limit. */
      finishReason: "stop" | "length";
      usage: CliUsage;
      costUsd?: number;
      /** How long the run took by the tool's own measurement. */
      durationMs?: number;
    }
  | { status: "rejected"; errorMessage: string; apiStatus?: number }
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
  login: {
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

const UNPARSED: CliOutcome = { status: "unparsed" };

function rejected(errorMessage = "", apiStatus?: unknown): CliOutcome {
  return {
    status: "rejected",
    errorMessage,
    ...optionalNumber("apiStatus", apiStatus),
  };
}

/** A tool-reported duration is kept only when it is a real, non-negative number. */
function optionalDurationMs(value: unknown): { durationMs?: number } {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? { durationMs: value }
    : {};
}

/** The last step of every parser: a reply must be a non-empty string. */
function success(
  content: unknown,
  finishReason: "stop" | "length",
  usage: CliUsage,
  reported: { costUsd?: unknown; durationMs?: unknown } = {}
): CliOutcome {
  if (typeof content !== "string" || content.length === 0) return rejected();
  return {
    status: "success",
    content,
    finishReason,
    usage,
    ...optionalNumber("costUsd", reported.costUsd),
    ...optionalDurationMs(reported.durationMs),
  };
}

/**
 * The `{"type":"result","subtype":"success","is_error":false}` envelope Claude
 * Code prints. Returns the rejection when `body` is not one.
 *
 * A reported HTTP error status (`api_error_status` other than null) always
 * rejects, whatever the other fields say: a run that names a 401 is not a
 * success because it also printed `subtype: "success"` and some text.
 */
function rejectUnlessSuccessResult(
  body: Record<string, unknown>
): CliOutcome | undefined {
  // Only with `is_error: true` is `result` the tool's error text, not a reply.
  const errorMessage = body.is_error === true ? asString(body.result) : "";
  if (body.is_error === true || body.api_error_status != null) {
    return rejected(errorMessage, body.api_error_status);
  }
  if (
    body.type !== "result" ||
    body.subtype !== "success" ||
    body.is_error !== false
  ) {
    return rejected("", body.api_error_status);
  }
  return undefined;
}

/** Claude stop reasons that mean the reply is whole. */
const CLAUDE_COMPLETE_STOP_REASONS = new Set(["end_turn", "stop_sequence"]);
const CLAUDE_TOKEN_LIMIT_STOP_REASON = "max_tokens";

/**
 * Claude Code prints one JSON object. A reply counts only when it is a
 * successful result; `stop_reason`, when the CLI reports one, must say the
 * model finished or ran into its token limit.
 */
function parseClaudeOutput(stdout: string): CliOutcome {
  const body = parseJsonRecord(stdout);
  if (!body) return UNPARSED;
  const rejection = rejectUnlessSuccessResult(body);
  if (rejection) return rejection;

  const stopReason: unknown = body.stop_reason;
  let finishReason: "stop" | "length" = "stop";
  if (stopReason === CLAUDE_TOKEN_LIMIT_STOP_REASON) finishReason = "length";
  else if (
    // Absent or null means the CLI did not report one.
    stopReason != null &&
    !(typeof stopReason === "string" && CLAUDE_COMPLETE_STOP_REASONS.has(stopReason))
  ) {
    return rejected();
  }

  const usage = asRecord(body.usage);
  return success(
    body.result,
    finishReason,
    {
      promptTokens:
        asCount(usage.input_tokens) +
        asCount(usage.cache_read_input_tokens) +
        asCount(usage.cache_creation_input_tokens),
      completionTokens: asCount(usage.output_tokens),
      ...optionalNumber("cachedPromptTokens", usage.cache_read_input_tokens),
    },
    { costUsd: body.total_cost_usd, durationMs: body.duration_ms }
  );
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
};

export function isCliTool(value: string): value is CliTool {
  return Object.prototype.hasOwnProperty.call(CLI_TOOLS, value);
}
