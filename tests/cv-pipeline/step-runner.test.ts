import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  estimateCostUsd,
  parsePriceTable,
  runStep,
  type FailureKind,
  type StepChat,
  type StepChatResult,
  type StepRequest,
} from "../../app/api/lib/cv-pipeline/step-runner";
import type { ParseResult } from "../../app/api/lib/cv-pipeline/parse";

class Fail extends Error {
  constructor(readonly kind: FailureKind) {
    super(kind);
  }
}

function answer(content: string, extra: Partial<StepChatResult> = {}): StepChatResult {
  return { content, usage: { promptTokens: 1000, completionTokens: 200 }, finishReason: "stop", ...extra };
}

type Script = (StepChatResult | Fail)[];

function harness(script: Script) {
  const calls: { model: string; user: string; system: string; effort?: string }[] = [];
  let clock = 0;
  const chat: StepChat = async (prompt, options) => {
    calls.push({ model: options.model, user: prompt.user, system: prompt.system, effort: options.effort });
    clock += 50;
    const next = script.shift();
    if (!next) throw new Error("script ran out");
    if (next instanceof Fail) throw next;
    return next;
  };
  const deps = {
    chat,
    classify: (error: unknown): FailureKind => (error instanceof Fail ? error.kind : "error"),
    now: () => clock,
  };
  return { deps, calls };
}

const parseNumber = (text: string): ParseResult<number> =>
  /^\d+$/.test(text) ? { ok: true, data: Number(text) } : { ok: false, error: "value must be a number" };

function request(models: string[], extra: Partial<StepRequest<number>> = {}): StepRequest<number> {
  return {
    step: "plan",
    models,
    prompt: { system: "SYSTEM", user: "USER" },
    parse: parseNumber,
    maxTokens: 4000,
    temperature: 0.2,
    ...extra,
  };
}

afterEach(() => {
  delete process.env.CV_PIPELINE_ATTEMPTS_PER_MODEL;
  delete process.env.CV_PIPELINE_PRICES;
});

describe("runStep", () => {
  it("returns the parsed answer from the first model, with one telemetry row", async () => {
    const { deps, calls } = harness([answer("42", { costUsd: 0.03 })]);
    const result = await runStep(deps, request(["a/one", "b/two"], { effort: "low" }));
    assert.ok(result.ok);
    assert.equal(result.data, 42);
    assert.equal(result.model, "a/one");
    assert.deepEqual(result.telemetry, [
      { step: "plan", model: "a/one", attempt: 1, outcome: "ok", ms: 50, promptTokens: 1000, completionTokens: 200, estCostUsd: 0.03 },
    ]);
    assert.deepEqual(calls.map((call) => [call.model, call.effort]), [["a/one", "low"]]);
  });

  it("moves to the next model at once on a usage limit or an unavailable tool", async () => {
    for (const kind of ["usage_limit", "unavailable"] as const) {
      const { deps, calls } = harness([new Fail(kind), answer("7")]);
      const result = await runStep(deps, request(["a/one", "b/two"]));
      assert.ok(result.ok, kind);
      assert.equal(result.model, "b/two");
      assert.deepEqual(calls.map((call) => call.model), ["a/one", "b/two"]);
      assert.equal(result.telemetry[0].outcome, kind === "usage_limit" ? "usage_limit" : "error");
    }
  });

  it("tries the same model once more after a timeout or an error, then moves on", async () => {
    const { deps, calls } = harness([new Fail("timeout"), new Fail("error"), answer("7")]);
    const result = await runStep(deps, request(["a/one", "b/two"]));
    assert.ok(result.ok);
    assert.deepEqual(calls.map((call) => call.model), ["a/one", "a/one", "b/two"]);
    assert.deepEqual(result.telemetry.map((row) => [row.model, row.attempt, row.outcome]), [
      ["a/one", 1, "timeout"],
      ["a/one", 2, "error"],
      ["b/two", 1, "ok"],
    ]);
  });

  it("asks the same model again when the answer cannot be used, telling it what was wrong", async () => {
    const { deps, calls } = harness([answer("PRIVATE-ANSWER"), answer("9")]);
    const result = await runStep(deps, request(["a/one"]));
    assert.ok(result.ok);
    assert.equal(result.data, 9);
    assert.equal(calls[0].user, "USER");
    assert.ok(calls[1].user.startsWith("USER"));
    assert.ok(calls[1].user.includes("value must be a number"));
    assert.ok(!calls[1].user.includes("PRIVATE-ANSWER"));
    assert.deepEqual(result.telemetry.map((row) => row.outcome), ["bad_output", "ok"]);
    assert.equal(result.telemetry[0].completionTokens, 200, "a wasted attempt still counts its tokens");
  });

  it("treats an answer cut off at the token limit as unusable, even if it parses", async () => {
    const { deps } = harness([answer("12", { finishReason: "length" }), answer("12")]);
    const result = await runStep(deps, request(["a/one"]));
    assert.ok(result.ok);
    assert.deepEqual(result.telemetry.map((row) => row.outcome), ["bad_output", "ok"]);
  });

  it("treats a refused, filtered or otherwise unfinished answer as unusable, even if it parses", async () => {
    for (const finishReason of ["refusal", "content_filter", "other"] as const) {
      const { deps, calls } = harness([answer("12", { finishReason }), answer("12", { finishReason }), answer("7")]);
      const result = await runStep(deps, request(["a/one", "b/two"]));
      assert.ok(result.ok, finishReason);
      assert.equal(result.data, 7);
      assert.equal(result.model, "b/two");
      assert.deepEqual(result.telemetry.map((row) => row.outcome), ["bad_output", "bad_output", "ok"]);
      assert.ok(!calls[1].user.includes("12"), "the retry does not quote the answer");
    }
  });

  it("reads an answer whose ending the provider did not report", async () => {
    const { deps } = harness([answer("12", { finishReason: null })]);
    const result = await runStep(deps, request(["a/one"]));
    assert.ok(result.ok);
  });

  it("fails with the last outcome when every model is used up, and never invents an answer", async () => {
    const { deps, calls } = harness([answer("x"), answer("y"), new Fail("usage_limit")]);
    const result = await runStep(deps, request(["a/one", "b/two"]));
    assert.ok(!result.ok);
    assert.equal(result.reason, "usage_limit");
    assert.equal(calls.length, 3);
    assert.equal(result.telemetry.length, 3);

    const bad = harness([answer("x"), answer("y")]);
    const badResult = await runStep(bad.deps, request(["a/one"]));
    assert.ok(!badResult.ok);
    assert.equal(badResult.reason, "bad_output");
  });

  it("stops at once when the caller aborts, without trying another model", async () => {
    const { deps, calls } = harness([new Fail("aborted"), answer("1")]);
    const result = await runStep(deps, request(["a/one", "b/two"]));
    assert.ok(!result.ok);
    assert.equal(result.reason, "aborted");
    assert.equal(calls.length, 1);

    const controller = new AbortController();
    controller.abort();
    const before = harness([answer("1")]);
    const early = await runStep(before.deps, request(["a/one"], { signal: controller.signal }));
    assert.ok(!early.ok);
    assert.equal(before.calls.length, 0);
  });

  it("honours CV_PIPELINE_ATTEMPTS_PER_MODEL", async () => {
    process.env.CV_PIPELINE_ATTEMPTS_PER_MODEL = "1";
    const { deps, calls } = harness([new Fail("timeout"), answer("3")]);
    const result = await runStep(deps, request(["a/one", "b/two"]));
    assert.ok(result.ok);
    assert.deepEqual(calls.map((call) => call.model), ["a/one", "b/two"]);
  });

  it("refuses an attempt count that is not a whole number from 1 to the cap, before calling anything", async () => {
    for (const value of ["9999999999999999", "0", "1.5", "lots"]) {
      process.env.CV_PIPELINE_ATTEMPTS_PER_MODEL = value;
      const { deps, calls } = harness([answer("1")]);
      await assert.rejects(() => runStep(deps, request(["a/one"])), /CV_PIPELINE_ATTEMPTS_PER_MODEL/, value);
      assert.equal(calls.length, 0);
    }
  });

  it("fails without calling anything when no model is configured", async () => {
    const { deps, calls } = harness([]);
    const result = await runStep(deps, request([]));
    assert.ok(!result.ok);
    assert.equal(result.reason, "error");
    assert.equal(calls.length, 0);
  });

  it("estimates cost from the price table when the provider reports none", async () => {
    process.env.CV_PIPELINE_PRICES = JSON.stringify({ "a/one": { in: 3, out: 15 } });
    const { deps } = harness([answer("5")]);
    const result = await runStep(deps, request(["a/one"]));
    assert.ok(result.ok);
    assert.equal(result.telemetry[0].estCostUsd, 0.006);
  });
});

describe("price table", () => {
  const table = parsePriceTable(JSON.stringify({ opus: { in: 5, out: 25, cachedIn: 0.5 }, "opus-mini": { in: 1, out: 5 }, bad: { in: "free" }, worse: 4 }));

  it("keeps valid rows and ignores malformed ones", () => {
    assert.deepEqual(Object.keys(table).sort(), ["opus", "opus-mini"]);
    assert.deepEqual(parsePriceTable("not json"), {});
    assert.deepEqual(parsePriceTable(undefined), {});
  });

  it("matches the longest key contained in the model name", () => {
    const usage = { promptTokens: 1_000_000, completionTokens: 1_000_000 };
    assert.equal(estimateCostUsd("cli/claude/opus-mini-5", usage, table), 6);
    assert.equal(estimateCostUsd("cli/claude/opus-5", usage, table), 30);
    assert.equal(estimateCostUsd("x/unknown", usage, table), 0);
  });

  it("prices cached prompt tokens at the cached rate", () => {
    const cost = estimateCostUsd("anthropic/opus", { promptTokens: 1_000_000, completionTokens: 0, cachedPromptTokens: 600_000 }, table);
    assert.equal(cost, 0.4 * 5 + 0.6 * 0.5);
  });
});
