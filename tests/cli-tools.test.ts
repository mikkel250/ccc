import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CLI_TOOLS, type CliOutcome } from "../app/api/lib/cli-tools";

type Json = Record<string, unknown>;

const REJECTED_SILENT: CliOutcome = { status: "rejected", errorMessage: "" };

function assertSuccess(
  outcome: CliOutcome,
  content: string,
  finishReason: "stop" | "length" = "stop"
): void {
  assert.equal(outcome.status, "success", JSON.stringify(outcome));
  if (outcome.status !== "success") return;
  assert.equal(outcome.content, content);
  assert.equal(outcome.finishReason, finishReason);
}

describe("claude output", () => {
  const parse = (body: Json | string): CliOutcome =>
    CLI_TOOLS.claude.parse(typeof body === "string" ? body : JSON.stringify(body));
  const result = (fields: Json = {}): Json => ({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "the answer",
    ...fields,
  });

  it("reads a complete result with usage and cost", () => {
    assert.deepEqual(
      parse(
        result({
          usage: {
            input_tokens: 10,
            output_tokens: 20,
            cache_read_input_tokens: 30,
            cache_creation_input_tokens: 40,
          },
          total_cost_usd: 0.25,
        })
      ),
      {
        status: "success",
        content: "the answer",
        finishReason: "stop",
        usage: { promptTokens: 80, completionTokens: 20, cachedPromptTokens: 30 },
        costUsd: 0.25,
      }
    );
  });

  it("reports the duration the tool measured", () => {
    const outcome = parse(result({ duration_ms: 1234 }));
    assert.equal(outcome.status === "success" && outcome.durationMs, 1234);
    const fractional = parse(result({ duration_ms: 0.5 }));
    assert.equal(fractional.status === "success" && fractional.durationMs, 0.5);
  });

  for (const duration of [-1, "1234", null, [1234], { ms: 1234 }, true]) {
    it(`leaves out a duration of ${JSON.stringify(duration)} and keeps the reply`, () => {
      const outcome = parse(result({ duration_ms: duration }));
      assertSuccess(outcome, "the answer");
      assert.equal("durationMs" in outcome, false);
    });
  }

  it("leaves out a duration no JSON number can hold", () => {
    // 1e999 parses to Infinity.
    const outcome = parse(
      '{"type":"result","subtype":"success","is_error":false,"result":"the answer","duration_ms":1e999}'
    );
    assertSuccess(outcome, "the answer");
    assert.equal("durationMs" in outcome, false);
  });

  for (const stopReason of ["end_turn", "stop_sequence", null]) {
    it(`reports stop for stop_reason ${JSON.stringify(stopReason)}`, () => {
      assertSuccess(parse(result({ stop_reason: stopReason })), "the answer");
    });
  }

  it("reports length for stop_reason max_tokens", () => {
    assertSuccess(
      parse(result({ stop_reason: "max_tokens", result: "partial" })),
      "partial",
      "length"
    );
  });

  for (const stopReason of ["tool_use", "pause_turn", "refusal", "", 7]) {
    it(`rejects stop_reason ${JSON.stringify(stopReason)}`, () => {
      assert.deepEqual(parse(result({ stop_reason: stopReason })), REJECTED_SILENT);
    });
  }

  for (const [name, fields] of [
    ["a missing type", { type: undefined }],
    ["another type", { type: "assistant" }],
    ["a missing subtype", { subtype: undefined }],
    ["an error subtype", { subtype: "error_during_execution" }],
    ["a missing is_error", { is_error: undefined }],
    ["an is_error that is not a boolean", { is_error: "false" }],
    ["a result that is not a string", { result: { text: "the answer" } }],
    ["an empty result", { result: "" }],
  ] as const) {
    it(`rejects ${name} without treating the reply as an error message`, () => {
      assert.deepEqual(parse(result(fields)), REJECTED_SILENT);
    });
  }

  it("reports the tool's error text and HTTP status for a failed call", () => {
    assert.deepEqual(
      parse(result({ is_error: true, result: "denied", api_error_status: 401 })),
      { status: "rejected", errorMessage: "denied", apiStatus: 401 }
    );
  });

  for (const apiStatus of [401, 403, 429, 500]) {
    it(`rejects an envelope that reports HTTP ${apiStatus}, even one that also says success`, () => {
      assert.deepEqual(parse(result({ api_error_status: apiStatus })), {
        status: "rejected",
        errorMessage: "",
        apiStatus,
      });
    });
  }

  it("rejects an envelope whose HTTP error status is not a number", () => {
    assert.deepEqual(parse(result({ api_error_status: "401" })), REJECTED_SILENT);
  });

  it("accepts an envelope whose HTTP error status is null", () => {
    assertSuccess(parse(result({ api_error_status: null })), "the answer");
  });

  for (const stdout of ["", "not json", '{"type":"result"', "[1]", '"text"']) {
    it(`does not parse ${JSON.stringify(stdout)}`, () => {
      assert.deepEqual(parse(stdout), { status: "unparsed" });
    });
  }
});

describe("claude output: more than one result", () => {
  const parse = (stdout: string): CliOutcome => CLI_TOOLS.claude.parse(stdout);
  const result = (text: unknown): string => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text });

  // The reply is the one `result` string of the one object the CLI prints. Anything that could
  // carry a second answer is not a reply at all, so a caller never gets only the first of two.
  const several: [string, string][] = [
    ["two result objects on two lines", `${result("FIRST")}\n${result("SECOND")}`],
    ["two result objects end to end", `${result("FIRST")}${result("SECOND")}`],
    ["a list of result objects", `[${result("FIRST")},${result("SECOND")}]`],
    ["a result that is a list of text blocks", result([{ type: "text", text: "FIRST" }, { type: "text", text: "SECOND" }])],
    ["text after the result object", `${result("FIRST")}\nSECOND`],
  ];
  for (const [name, stdout] of several) {
    it(`gives no reply for ${name}`, () => {
      assert.notEqual(parse(stdout).status, "success");
    });
  }
});

describe("claude login status", () => {
  const { login } = CLI_TOOLS.claude;
  const status = (fields: Json, exitCode: number | null = 0) =>
    login!.isSubscription({ exitCode, stdout: JSON.stringify(fields) });

  it("accepts only a claude.ai login from a check that exited 0", () => {
    assert.equal(status({ loggedIn: true, authMethod: "claude.ai" }), true);
    assert.equal(status({ loggedIn: true, authMethod: "claude.ai" }, 1), false);
    assert.equal(status({ loggedIn: true, authMethod: "claude.ai" }, null), false);
    assert.equal(status({ loggedIn: true, authMethod: "api_key" }), false);
    assert.equal(status({ loggedIn: false, authMethod: "claude.ai" }), false);
    assert.equal(login!.isSubscription({ exitCode: 0, stdout: "not json" }), false);
  });
});
