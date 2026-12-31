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

describe("cursor output", () => {
  const parse = (body: Json | string): CliOutcome =>
    CLI_TOOLS.cursor.parse(typeof body === "string" ? body : JSON.stringify(body));
  const result = (fields: Json = {}): Json => ({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "the answer",
    usage: { input_tokens: 5, output_tokens: 6 },
    ...fields,
  });

  it("reads a complete result", () => {
    assert.deepEqual(parse(result()), {
      status: "success",
      content: "the answer",
      finishReason: "stop",
      usage: { promptTokens: 5, completionTokens: 6 },
    });
  });

  it("reports the duration the tool measured, when it is a usable number", () => {
    assert.deepEqual(parse(result({ duration_ms: 987, duration_api_ms: 900 })), {
      status: "success",
      content: "the answer",
      finishReason: "stop",
      usage: { promptTokens: 5, completionTokens: 6 },
      durationMs: 987,
    });
    assert.equal("durationMs" in parse(result({ duration_ms: -5 })), false);
  });

  for (const [name, fields] of [
    ["a missing type", { type: undefined }],
    ["a missing subtype", { subtype: undefined }],
    ["an error subtype", { subtype: "error" }],
    ["a missing is_error", { is_error: undefined }],
    ["a result that is not a string", { result: ["the answer"] }],
    ["an empty result", { result: "" }],
  ] as const) {
    it(`rejects ${name}`, () => {
      assert.deepEqual(parse(result(fields)), REJECTED_SILENT);
    });
  }

  it("reports the tool's error message", () => {
    assert.deepEqual(parse({ type: "error", message: "You're out of usage" }), {
      status: "rejected",
      errorMessage: "You're out of usage",
    });
    assert.deepEqual(parse(result({ is_error: true, result: "broke" })), {
      status: "rejected",
      errorMessage: "broke",
    });
  });

  it("does not parse text that is not one JSON object", () => {
    assert.deepEqual(parse("You have hit your weekly limit"), {
      status: "unparsed",
    });
  });
});

describe("pi output", () => {
  const parse = (events: Json[] | string): CliOutcome =>
    CLI_TOOLS.pi.parse(
      typeof events === "string"
        ? events
        : events.map((event) => `${JSON.stringify(event)}\n`).join("")
    );

  const user = { role: "user", content: "the prompt mentions quota" };
  const assistant = (fields: Json = {}): Json => ({
    role: "assistant",
    content: [
      { type: "thinking", thinking: "hmm" },
      { type: "text", text: "the " },
      { type: "text", text: "answer" },
    ],
    usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: { total: 0.5 } },
    stopReason: "stop",
    ...fields,
  });
  const failed = (errorMessage: string): Json =>
    assistant({ content: [], stopReason: "error", errorMessage });
  const session = { type: "session", version: 3, id: "fake" };
  const turn = (message: Json, turnEndMessage: Json = message): Json[] => [
    { type: "turn_start" },
    { type: "message_start", message: user },
    { type: "message_end", message: user },
    { type: "message_start", message: { ...message, content: [] } },
    { type: "message_end", message },
    { type: "turn_end", message: turnEndMessage, toolResults: [] },
  ];
  // `closing` and `settlement` replace the documented fields, so a test can
  // also leave one out.
  const agentRun = (
    turns: Json[][],
    closing: Json = { willRetry: false }
  ): Json[] => [
    { type: "agent_start" },
    ...turns.flat(),
    { type: "agent_end", messages: [], ...closing },
  ];
  const settled = (settlement: Json = { aborted: false }): Json => ({
    type: "agent_settled",
    ...settlement,
  });
  const complete = (message: Json = assistant()): Json[] => [
    session,
    ...agentRun([turn(message)]),
    settled(),
  ];

  it("reads the final assistant message of a settled run, which carries no run duration", () => {
    assert.deepEqual(parse(complete()), {
      status: "success",
      content: "the answer",
      finishReason: "stop",
      usage: { promptTokens: 8, completionTokens: 2, cachedPromptTokens: 3 },
      costUsd: 0.5,
    });
  });

  it("accepts CRLF record endings", () => {
    const stdout = complete()
      .map((event) => `${JSON.stringify(event)}\r\n`)
      .join("");
    assertSuccess(parse(stdout), "the answer");
  });

  it("takes the answer from the last message, not an earlier turn", () => {
    const earlier = assistant({ content: [{ type: "text", text: "earlier" }] });
    assertSuccess(
      parse([session, ...agentRun([turn(earlier), turn(assistant())]), settled()]),
      "the answer"
    );
  });

  it("accepts a run that failed, was retried and then completed", () => {
    assertSuccess(
      parse([
        session,
        ...agentRun([turn(failed("529 overloaded"))], { willRetry: true }),
        { type: "auto_retry_start", attempt: 1, errorMessage: "529 overloaded" },
        ...agentRun([turn(assistant())]),
        { type: "auto_retry_end", success: true, attempt: 2 },
        settled(),
      ]),
      "the answer"
    );
  });

  it("accepts a retry whose success is reported right after the final message, as pi does", () => {
    const [turnStart, userStart, userEnd, messageStart, messageEnd, turnEnd] =
      turn(assistant());
    assertSuccess(
      parse([
        session,
        ...agentRun([turn(failed("529 overloaded"))], { willRetry: true }),
        { type: "auto_retry_start", attempt: 1, errorMessage: "529 overloaded" },
        ...agentRun([
          [
            turnStart!,
            userStart!,
            userEnd!,
            messageStart!,
            messageEnd!,
            { type: "auto_retry_end", success: true, attempt: 1 },
            turnEnd!,
          ],
        ]),
        settled(),
      ]),
      "the answer"
    );
  });

  it("rejects a final run with no assistant message, whatever an earlier run answered", () => {
    assert.deepEqual(
      parse([session, ...agentRun([turn(assistant())]), ...agentRun([]), settled()]),
      REJECTED_SILENT
    );
  });

  it("rejects a final run whose only message is the user's, after an earlier answer", () => {
    assert.deepEqual(
      parse([
        session,
        ...agentRun([turn(assistant())]),
        ...agentRun([
          [
            { type: "turn_start" },
            { type: "message_start", message: user },
            { type: "message_end", message: user },
          ],
        ]),
        settled(),
      ]),
      REJECTED_SILENT
    );
  });

  it("rejects a final run that has the turn_end but not the message, after an earlier answer", () => {
    assert.deepEqual(
      parse([
        session,
        ...agentRun([turn(assistant())]),
        ...agentRun([
          [
            { type: "turn_start" },
            { type: "turn_end", message: assistant(), toolResults: [] },
          ],
        ]),
        settled(),
      ]),
      REJECTED_SILENT
    );
  });

  it("rejects a stream with no agent_start", () => {
    assert.deepEqual(
      parse([
        session,
        ...turn(assistant()),
        { type: "agent_end", messages: [], willRetry: false },
        settled(),
      ]),
      REJECTED_SILENT
    );
  });

  it("rejects an answer when the last auto_retry_end says the retry failed", () => {
    assert.deepEqual(
      parse([
        session,
        ...agentRun([turn(failed("529 overloaded"))], { willRetry: true }),
        { type: "auto_retry_start", attempt: 1, errorMessage: "529 overloaded" },
        ...agentRun([turn(assistant())]),
        { type: "auto_retry_end", success: false, attempt: 2, finalError: "failed" },
        settled(),
      ]),
      { status: "rejected", errorMessage: "failed" }
    );
  });

  it("rejects an answer when a failed auto_retry_end follows a successful one", () => {
    assert.deepEqual(
      parse([
        session,
        ...agentRun([turn(assistant())]),
        { type: "auto_retry_end", success: true, attempt: 1 },
        { type: "auto_retry_end", success: false, attempt: 2, finalError: "gave up" },
        settled(),
      ]),
      { status: "rejected", errorMessage: "gave up" }
    );
  });

  for (const success of [undefined, "true", null]) {
    it(`rejects an answer when the last auto_retry_end has success ${JSON.stringify(success)}`, () => {
      assert.deepEqual(
        parse([
          session,
          ...agentRun([turn(assistant())]),
          { type: "auto_retry_end", success, attempt: 1 },
          settled(),
        ]),
        REJECTED_SILENT
      );
    });
  }

  it("reports length for a message cut off at the token limit", () => {
    assertSuccess(
      parse(complete(assistant({ stopReason: "length" }))),
      "the answer",
      "length"
    );
  });

  it("rejects a stream that stops right after agent_end", () => {
    assert.deepEqual(parse(complete().slice(0, -1)), REJECTED_SILENT);
  });

  for (const settlement of [{ aborted: true }, {}, { aborted: "false" }]) {
    it(`rejects the settlement ${JSON.stringify(settlement)}`, () => {
      assert.deepEqual(
        parse([session, ...agentRun([turn(assistant())]), settled(settlement)]),
        REJECTED_SILENT
      );
    });
  }

  it("rejects a stream that goes on after the settlement", () => {
    assert.deepEqual(
      parse([...complete(), { type: "agent_start" }]),
      REJECTED_SILENT
    );
  });

  for (const closing of [{ willRetry: true }, {}, { willRetry: "false" }]) {
    it(`rejects a closing agent_end with ${JSON.stringify(closing)}`, () => {
      assert.deepEqual(
        parse([session, ...agentRun([turn(assistant())], closing), settled()]),
        REJECTED_SILENT
      );
    });
  }

  it("rejects a settlement with no agent_end before it", () => {
    assert.deepEqual(
      parse([session, { type: "agent_start" }, ...turn(assistant()), settled()]),
      REJECTED_SILENT
    );
  });

  it("rejects work that started after the closing agent_end", () => {
    assert.deepEqual(
      parse([
        session,
        ...agentRun([turn(assistant())]),
        { type: "agent_start" },
        { type: "turn_start" },
        settled(),
      ]),
      REJECTED_SILENT
    );
  });

  it("rejects a failed final message even when a stale turn_end says it worked", () => {
    assert.deepEqual(
      parse([
        session,
        ...agentRun([turn(failed("PRIVATE broke"), assistant())]),
        settled(),
      ]),
      { status: "rejected", errorMessage: "PRIVATE broke" }
    );
  });

  it("rejects a turn_end that carries other text than the final message", () => {
    const other = assistant({ content: [{ type: "text", text: "stale answer" }] });
    assert.deepEqual(
      parse([session, ...agentRun([turn(assistant(), other)]), settled()]),
      REJECTED_SILENT
    );
  });

  it("rejects a final message that no turn_end followed", () => {
    const events = complete().filter((event) => event.type !== "turn_end");
    assert.deepEqual(parse(events), REJECTED_SILENT);
  });

  it("rejects an earlier good turn followed by a failed one", () => {
    assert.deepEqual(
      parse([
        session,
        ...agentRun([turn(assistant()), turn(failed("broke"))]),
        settled(),
      ]),
      { status: "rejected", errorMessage: "broke" }
    );
  });

  for (const stopReason of ["error", "aborted", "pending", "toolUse", "deferred", "", undefined]) {
    it(`rejects the stop reason ${JSON.stringify(stopReason)}`, () => {
      assert.deepEqual(parse(complete(assistant({ stopReason }))), REJECTED_SILENT);
    });
  }

  it("rejects a final message with no text", () => {
    assert.deepEqual(
      parse(complete(assistant({ content: [{ type: "thinking", thinking: "x" }] }))),
      REJECTED_SILENT
    );
  });

  it("reports the final message's own error as the one error field, not joined to the retry's", () => {
    assert.deepEqual(
      parse([
        session,
        ...agentRun([turn(failed("You have hit your ChatGPT usage limit"))]),
        { type: "auto_retry_end", success: false, attempt: 3, finalError: "gave up" },
        settled(),
      ]),
      {
        status: "rejected",
        errorMessage: "You have hit your ChatGPT usage limit",
      }
    );
  });

  it("reports the retry's final error when the final run's message reported none", () => {
    assert.deepEqual(
      parse([
        session,
        ...agentRun([turn(assistant({ stopReason: "error" }))]),
        { type: "auto_retry_end", success: false, attempt: 3, finalError: "gave up" },
        settled(),
      ]),
      { status: "rejected", errorMessage: "gave up" }
    );
  });

  it("never reports an earlier run's error for a final run that reported none", () => {
    assert.deepEqual(
      parse([
        session,
        ...agentRun([turn(failed("You have hit your ChatGPT usage limit"))], {
          willRetry: true,
        }),
        ...agentRun([]),
        settled(),
      ]),
      REJECTED_SILENT
    );
  });

  it("never reports prompt text echoed in the stream as an error message", () => {
    assert.deepEqual(
      parse([session, { type: "agent_start" }, { type: "message_end", message: user }]),
      REJECTED_SILENT
    );
  });

  it("does not parse a stream with a cut-off or non-JSON line", () => {
    const lines = complete().map((event) => JSON.stringify(event));
    assert.deepEqual(parse(`${lines.join("\n")}\n{"type":"agent_se`), {
      status: "unparsed",
    });
    assert.deepEqual(parse(["not json", ...lines].join("\n")), {
      status: "unparsed",
    });
    assert.deepEqual(parse(""), { status: "unparsed" });
  });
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
