import { describe, it, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "langsmith";
import { langsmithTracer, resolveLangSmithEndpoint } from "../app/api/lib/tracers/langsmith";
import { recordLangSmithTrace } from "../app/api/lib/tracers";
import type { ChatResponse } from "../app/api/lib/llm";

const basePayload = {
  provider: "openai" as const,
  model: "gpt-4o",
  messages: [{ role: "user" as const, content: "hi" }],
  systemPrompt: "system",
  response: {
    content: "hello",
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    model: "gpt-4o",
    finishReason: "stop",
  } satisfies ChatResponse,
  startTime: Date.now(),
  options: {},
};

describe("langsmithTracer.isEnabled", () => {
  const original = process.env.LANGSMITH_TRACING;

  afterEach(() => {
    if (original === undefined) delete process.env.LANGSMITH_TRACING;
    else process.env.LANGSMITH_TRACING = original;
  });

  it("is false when LANGSMITH_TRACING is unset", () => {
    delete process.env.LANGSMITH_TRACING;
    assert.equal(langsmithTracer.isEnabled(), false);
  });

  it("is true only when LANGSMITH_TRACING is exactly 'true'", () => {
    process.env.LANGSMITH_TRACING = "true";
    assert.equal(langsmithTracer.isEnabled(), true);
    process.env.LANGSMITH_TRACING = "1";
    assert.equal(langsmithTracer.isEnabled(), false);
  });

  it(".env.example catalogs LangSmith opt-in vars with tracing off", () => {
    const catalog = readFileSync(join(process.cwd(), ".env.example"), "utf8");
    const tracing = catalog.match(/^LANGSMITH_TRACING=(.*)$/m);
    assert.ok(tracing, "LANGSMITH_TRACING must be catalogued in .env.example");
    assert.equal(tracing[1], "false");
    assert.match(catalog, /^LANGSMITH_API_KEY=/m);
    assert.match(catalog, /^LANGSMITH_PROJECT_NAME=/m);
    assert.match(catalog, /^#? ?LANGSMITH_WORKSPACE_ID=/m);
    const endpoint = catalog.match(/^#? ?LANGSMITH_ENDPOINT=(.*)$/m);
    assert.ok(endpoint, "LANGSMITH_ENDPOINT must be catalogued in .env.example");
    const saved = process.env.LANGSMITH_ENDPOINT;
    delete process.env.LANGSMITH_ENDPOINT;
    try {
      assert.equal(resolveLangSmithEndpoint(), endpoint[1]);
    } finally {
      if (saved === undefined) delete process.env.LANGSMITH_ENDPOINT;
      else process.env.LANGSMITH_ENDPOINT = saved;
    }
  });

  it("resolveLangSmithEndpoint returns an explicit LANGSMITH_ENDPOINT override", () => {
    const saved = process.env.LANGSMITH_ENDPOINT;
    process.env.LANGSMITH_ENDPOINT = "https://langsmith.example.test/api";
    try {
      assert.equal(
        resolveLangSmithEndpoint(),
        "https://langsmith.example.test/api"
      );
    } finally {
      if (saved === undefined) delete process.env.LANGSMITH_ENDPOINT;
      else process.env.LANGSMITH_ENDPOINT = saved;
    }
  });
});

describe("recordLangSmithTrace — fire-and-forget", () => {
  afterEach(() => {
    mock.restoreAll();
  });

  it("calls the tracer's record() with the exact payload", () => {
    const recordMock = mock.method(langsmithTracer, "record", async () => {});
    recordLangSmithTrace(basePayload);
    assert.equal(recordMock.mock.callCount(), 1);
    assert.deepEqual(recordMock.mock.calls[0]?.arguments[0], basePayload);
  });

  it("returns synchronously without exposing the underlying promise", () => {
    mock.method(langsmithTracer, "record", async () => {});
    const result = recordLangSmithTrace(basePayload);
    assert.equal(result, undefined);
  });

  it("swallows a rejection from record() without throwing", async () => {
    mock.method(langsmithTracer, "record", async () => {
      throw new Error("langsmith boom");
    });
    assert.doesNotThrow(() => recordLangSmithTrace(basePayload));
    await new Promise((resolve) => setImmediate(resolve));
  });
});

describe("langsmithTracer.record — a run the backend refuses", () => {
  const saved = { tracing: process.env.LANGSMITH_TRACING, key: process.env.LANGSMITH_API_KEY };
  const MARKER = "MARKER-7731";

  afterEach(() => {
    mock.restoreAll();
    if (saved.tracing === undefined) delete process.env.LANGSMITH_TRACING;
    else process.env.LANGSMITH_TRACING = saved.tracing;
    if (saved.key === undefined) delete process.env.LANGSMITH_API_KEY;
    else process.env.LANGSMITH_API_KEY = saved.key;
  });

  async function loggedFor(options: { redactFailureText?: boolean }, name: string): Promise<unknown[][]> {
    process.env.LANGSMITH_TRACING = "true";
    process.env.LANGSMITH_API_KEY = "test-key";
    mock.method(Client.prototype, "createRun", async () => {
      throw Object.assign(new Error(`run refused: ${MARKER}`), { name });
    });
    const errors: unknown[][] = [];
    mock.method(console, "error", (...args: unknown[]) => {
      errors.push(args);
    });
    await langsmithTracer.record({ ...basePayload, options });
    return errors;
  }

  it("logs a fixed class name only for a call that carried private text", async () => {
    for (const [name, shown] of [["InventedPrivateClient7731", "other"], [`Error ${MARKER}`, "other"], ["TypeError", "TypeError"]]) {
      assert.deepEqual(await loggedFor({ redactFailureText: true }, name), [["LangSmith trace failed:", shown]]);
      mock.restoreAll();
    }
  });

  it("logs the error itself for any other call", async () => {
    const [[label, error]] = await loggedFor({}, "Error");
    assert.equal(label, "LangSmith trace failed:");
    assert.ok(error instanceof Error && error.message.includes(MARKER));
  });
});
