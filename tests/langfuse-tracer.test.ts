import { describe, it, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  langfuseTracer,
  buildLangfuseGenerationUpdate,
} from "../app/api/lib/tracers/langfuse";
import { recordLangfuseTrace } from "../app/api/lib/tracers";
import { resetLangfuseOtelForTests } from "../app/api/lib/langfuse-otel";
import type { ChatResponse } from "../app/api/lib/llm";

const SECRET_SYSTEM = "MASTER_CV_SECRET_PROMPT_TOKEN_xyz";
const SECRET_USER = "CURATED_JSON_SECRET_USER_TOKEN_abc";
const SECRET_RESPONSE = "CURATED_RESPONSE_SECRET_TOKEN_def";

const basePayload = {
  provider: "openai" as const,
  model: "gpt-4o",
  messages: [{ role: "user" as const, content: SECRET_USER }],
  systemPrompt: SECRET_SYSTEM,
  response: {
    content: SECRET_RESPONSE,
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    model: "gpt-4o",
    finishReason: "stop",
  } satisfies ChatResponse,
  startTime: Date.now(),
  options: { source: "tailor-cv-curator", temperature: 0.2, maxTokens: 100 },
};

describe("langfuseTracer.isEnabled", () => {
  const original = process.env.LANGFUSE_TRACING;

  afterEach(() => {
    if (original === undefined) delete process.env.LANGFUSE_TRACING;
    else process.env.LANGFUSE_TRACING = original;
  });

  it("is false when LANGFUSE_TRACING is unset", () => {
    delete process.env.LANGFUSE_TRACING;
    assert.equal(langfuseTracer.isEnabled(), false);
  });

  it("is true only when LANGFUSE_TRACING is exactly 'true'", () => {
    process.env.LANGFUSE_TRACING = "true";
    assert.equal(langfuseTracer.isEnabled(), true);
    process.env.LANGFUSE_TRACING = "yes";
    assert.equal(langfuseTracer.isEnabled(), false);
  });

  it(".env.example defaults LANGFUSE_TRACING to false so copying it does not enable tracing", () => {
    const catalog = readFileSync(join(process.cwd(), ".env.example"), "utf8");
    const match = catalog.match(/^LANGFUSE_TRACING=(.*)$/m);
    assert.ok(match, "LANGFUSE_TRACING must be catalogued in .env.example");
    assert.equal(match[1], "false");
  });
});

describe("recordLangfuseTrace — awaited", () => {
  afterEach(() => {
    mock.restoreAll();
  });

  it("calls the tracer's record() with the exact payload and awaits it", async () => {
    const recordMock = mock.method(langfuseTracer, "record", async () => {});
    await recordLangfuseTrace(basePayload);
    assert.equal(recordMock.mock.callCount(), 1);
    assert.deepEqual(recordMock.mock.calls[0]?.arguments[0], basePayload);
  });

  it("resolves without throwing when record() rejects", async () => {
    mock.method(langfuseTracer, "record", async () => {
      throw new Error("langfuse boom");
    });
    await assert.doesNotReject(() => recordLangfuseTrace(basePayload));
  });

  it("returns when record() stays pending past LANGFUSE_FLUSH_TIMEOUT_MS", { timeout: 500 }, async () => {
    const saved = process.env.LANGFUSE_FLUSH_TIMEOUT_MS;
    process.env.LANGFUSE_FLUSH_TIMEOUT_MS = "30";
    mock.method(langfuseTracer, "record", async () => {
      await new Promise(() => {});
    });
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    try {
      const started = Date.now();
      await recordLangfuseTrace(basePayload);
      assert.ok(Date.now() - started < 400);
      assert.equal(warnings.length, 1);
      assert.match(String(warnings[0]?.[0]), /Langfuse trace timed out after 30ms/i);
    } finally {
      console.warn = originalWarn;
      if (saved === undefined) delete process.env.LANGFUSE_FLUSH_TIMEOUT_MS;
      else process.env.LANGFUSE_FLUSH_TIMEOUT_MS = saved;
    }
  });
});

describe("buildLangfuseGenerationUpdate — content redaction (R8b)", () => {
  it("redacts messages, system prompt, and response content to [REDACTED]", () => {
    const update = buildLangfuseGenerationUpdate(basePayload);
    assert.equal(update.input.messages, "[REDACTED]");
    assert.equal(update.input.system_prompt, "[REDACTED]");
    assert.equal(update.output.content, "[REDACTED]");
  });

  it("keeps usage, model, and source metadata", () => {
    const update = buildLangfuseGenerationUpdate(basePayload);
    assert.deepEqual(update.output.usage, basePayload.response.usage);
    assert.equal(update.model, "gpt-4o");
    assert.equal(update.metadata.source, "tailor-cv-curator");
    assert.deepEqual(update.usageDetails, {
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
    });
  });

  it("serialized export contains no master/curated fixture substrings", () => {
    const serialized = JSON.stringify(buildLangfuseGenerationUpdate(basePayload));
    assert.equal(serialized.includes(SECRET_SYSTEM), false);
    assert.equal(serialized.includes(SECRET_USER), false);
    assert.equal(serialized.includes(SECRET_RESPONSE), false);
  });

  it("defaults isFallback to false when langfusePrompt omits it", () => {
    const update = buildLangfuseGenerationUpdate({
      ...basePayload,
      langfusePrompt: { name: "cv-curator-json", version: 3 },
    });
    assert.deepEqual(update.prompt, {
      name: "cv-curator-json",
      version: 3,
      isFallback: false,
    });
  });

  it("preserves explicit isFallback true and false", () => {
    const asTrue = buildLangfuseGenerationUpdate({
      ...basePayload,
      langfusePrompt: {
        name: "cv-curator-json",
        version: 4,
        isFallback: true,
      },
    });
    assert.deepEqual(asTrue.prompt, {
      name: "cv-curator-json",
      version: 4,
      isFallback: true,
    });

    const asFalse = buildLangfuseGenerationUpdate({
      ...basePayload,
      langfusePrompt: {
        name: "cv-curator-json",
        version: 5,
        isFallback: false,
      },
    });
    assert.deepEqual(asFalse.prompt, {
      name: "cv-curator-json",
      version: 5,
      isFallback: false,
    });
  });
});

describe("langfuseTracer.record — a trace that cannot be built", () => {
  const saved = { ...process.env };
  const MARKER = "MARKER-7731";

  afterEach(() => {
    mock.restoreAll();
    resetLangfuseOtelForTests();
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
  });

  /** A payload whose token counts cannot be read: the tracer fails before it exports anything. */
  function unreadable(options: { redactFailureText?: boolean }, name: string) {
    const response = Object.defineProperty({ ...basePayload.response }, "usage", {
      get: () => {
        throw Object.assign(new Error(`cannot read: ${MARKER}`), { name });
      },
    });
    return { ...basePayload, response, options };
  }

  async function loggedFor(options: { redactFailureText?: boolean }, name: string): Promise<unknown[][]> {
    process.env.LANGFUSE_TRACING = "true";
    process.env.LANGFUSE_PUBLIC_KEY = "pk-test";
    process.env.LANGFUSE_SECRET_KEY = "sk-test";
    // Nothing listens here, and nothing is exported: the trace fails before a span exists.
    process.env.LANGFUSE_BASE_URL = "http://127.0.0.1:9";
    const errors: unknown[][] = [];
    mock.method(console, "error", (...args: unknown[]) => {
      errors.push(args);
    });
    mock.method(console, "log", () => {});
    await langfuseTracer.record(unreadable(options, name));
    return errors;
  }

  it("logs a fixed class name only for a call that carried private text", { timeout: 15000 }, async () => {
    for (const [name, shown] of [["InventedPrivateClient7731", "other"], [`Error ${MARKER}`, "other"], ["TypeError", "TypeError"]]) {
      assert.deepEqual(await loggedFor({ redactFailureText: true }, name), [["Langfuse trace failed:", shown]]);
      mock.restoreAll();
    }
  });

  it("logs the error's name and message for any other call", { timeout: 15000 }, async () => {
    assert.deepEqual(await loggedFor({}, "TypeError"), [["Langfuse trace failed:", { name: "TypeError", message: `cannot read: ${MARKER}` }]]);
  });
});
