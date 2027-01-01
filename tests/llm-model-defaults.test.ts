import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { trace } from "@opentelemetry/api";
import {
  chat,
  callDeepSeek,
  callOpenRouter,
  callAnthropic,
} from "../app/api/lib/llm";

function mockOpenAiChatResponse(model: string) {
  return {
    model,
    usage: {
      prompt_tokens: 1,
      completion_tokens: 1,
      total_tokens: 2,
    },
    choices: [
      {
        message: { content: "ok" },
        finish_reason: "stop",
      },
    ],
  };
}

describe("provider default models", () => {
  const originalAiModel = process.env.AI_MODEL;

  beforeEach(() => {
    delete process.env.AI_MODEL;
  });

  afterEach(() => {
    if (originalAiModel === undefined) delete process.env.AI_MODEL;
    else process.env.AI_MODEL = originalAiModel;
  });

  it("callDeepSeek uses the model from options", async () => {
    let capturedModel: string | undefined;
    const mockClient = {
      chat: {
        completions: {
          create: async (params: { model: string }) => {
            capturedModel = params.model;
            return mockOpenAiChatResponse(params.model);
          },
        },
      },
    } as unknown as OpenAI;

    await callDeepSeek(
      [{ role: "user", content: "Hi" }],
      "System",
      { deepseekClient: mockClient, model: "deepseek-v4-pro" }
    );

    assert.equal(capturedModel, "deepseek-v4-pro");
  });

  it("callOpenRouter uses the model from options", async () => {
    let capturedModel: string | undefined;
    const mockClient = {
      chat: {
        completions: {
          create: async (params: { model: string }) => {
            capturedModel = params.model;
            return mockOpenAiChatResponse(params.model);
          },
        },
      },
    } as unknown as OpenAI;

    await callOpenRouter(
      [{ role: "user", content: "Hi" }],
      "System",
      { model: "openai/gpt-5.4-mini" },
      mockClient
    );

    assert.equal(capturedModel, "openai/gpt-5.4-mini");
  });

  it("callAnthropic falls back to anthropic-models.json when models.list fails (namespaced input)", async () => {
    let capturedModel: string | undefined;
    const mockClient = {
      models: {
        list: async () => {
          throw new Error("Anthropic API unavailable");
        },
      },
      messages: {
        create: async (params: { model: string }) => {
          capturedModel = params.model;
          return {
            model: params.model,
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: "end_turn",
          };
        },
      },
    } as unknown as Anthropic;

    await callAnthropic(
      [{ role: "user", content: "Hi" }],
      "System",
      { anthropicClient: mockClient, model: "anthropic/haiku" }
    );

    assert.equal(capturedModel, "claude-haiku-4-5");
  });

  it("callAnthropic forwards abort signal to models.list", async () => {
    const controller = new AbortController();
    let listSignal: AbortSignal | undefined;
    const mockClient = {
      models: {
        list: async (
          _params?: unknown,
          options?: { signal?: AbortSignal }
        ) => {
          listSignal = options?.signal;
          return { data: [{ id: "claude-haiku-4-5" }] };
        },
      },
      messages: {
        create: async (params: { model: string }) => ({
          model: params.model,
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: "end_turn",
        }),
      },
    } as unknown as Anthropic;

    await callAnthropic([{ role: "user", content: "Hi" }], "System", {
      anthropicClient: mockClient,
      model: "anthropic/haiku",
      signal: controller.signal,
    });

    assert.equal(listSignal, controller.signal);
  });

  it("callAnthropic resolves sonnet alias to versioned model id", async () => {
    let capturedModel: string | undefined;
    const mockClient = {
      models: {
        list: async () => ({
          data: [{ id: "claude-sonnet-4-6" }],
        }),
      },
      messages: {
        create: async (params: { model: string }) => {
          capturedModel = params.model;
          return {
            model: params.model,
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: "end_turn",
          };
        },
      },
    } as unknown as Anthropic;

    await callAnthropic(
      [{ role: "user", content: "Hi" }],
      "System",
      { anthropicClient: mockClient, model: "sonnet" }
    );

    assert.equal(capturedModel, "claude-sonnet-4-6");
  });

  it("callAnthropic uses the provider's default sampling even with an explicit temperature", async () => {
    const mockClient = {
      messages: {
        create: async (params: { model: string }) => {
          assert.equal(Object.hasOwn(params, "temperature"), false);
          assert.equal(params.model, "claude-sonnet-5-6");
          return {
            model: params.model,
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: "end_turn",
          };
        },
      },
    } as unknown as Anthropic;

    const result = await callAnthropic([{ role: "user", content: "Hi" }], "System", {
      anthropicClient: mockClient,
      model: "anthropic/claude-sonnet-5-6",
      temperature: 0.3,
    });

    assert.equal(result.content, "ok");
  });

  it("does not export SDK spans for direct Anthropic requests", async (t) => {
    const env = ["ANTHROPIC_API_KEY", "ANTHROPIC_OPEN_TELEMETRY"] as const;
    const saved = env.map((key) => process.env[key]);
    const exported: string[] = [];
    const sdk = new NodeSDK({
      autoDetectResources: false,
      traceExporter: {
        export(spans, done) {
          exported.push(...spans.map((span) => span.name));
          done({ code: 0 });
        },
        async shutdown() {},
      },
    });
    process.env.ANTHROPIC_API_KEY = "invented-test-key";
    process.env.ANTHROPIC_OPEN_TELEMETRY = "true";
    t.mock.method(globalThis, "fetch", async () => Response.json({
      model: "claude-sonnet-5-6",
      content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: 1, output_tokens: 1 },
      stop_reason: "end_turn",
    }));

    try {
      sdk.start();
      const result = await callAnthropic([{ role: "user", content: "Hi" }], "System", {
        model: "anthropic/claude-sonnet-5-6",
      });
      assert.equal(result.content, "ok");
    } finally {
      await sdk.shutdown();
      trace.disable();
      env.forEach((key, index) => {
        const value = saved[index];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
    }
    assert.deepEqual(exported, []);
  });

  it("callAnthropic passes through pinned versioned model IDs", async () => {
    let capturedModel: string | undefined;
    const mockClient = {
      messages: {
        create: async (params: { model: string }) => {
          capturedModel = params.model;
          return {
            model: params.model,
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: "end_turn",
          };
        },
      },
    } as unknown as Anthropic;

    await callAnthropic(
      [{ role: "user", content: "Hi" }],
      "System",
      { anthropicClient: mockClient, model: "claude-sonnet-4-6" }
    );

    assert.equal(capturedModel, "claude-sonnet-4-6");
  });

  it("callAnthropic resolves opus alias and strips anthropic/ prefix", async () => {
    let capturedModel: string | undefined;
    const mockClient = {
      models: {
        list: async () => ({
          data: [{ id: "claude-opus-4-8" }],
        }),
      },
      messages: {
        create: async (params: { model: string }) => {
          capturedModel = params.model;
          return {
            model: params.model,
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: "end_turn",
          };
        },
      },
    } as unknown as Anthropic;

    await callAnthropic(
      [{ role: "user", content: "Hi" }],
      "System",
      { anthropicClient: mockClient, model: "anthropic/claude-sonnet-4-6" }
    );

    // anthropic/ prefix stripped, versioned ID passes through
    assert.equal(capturedModel, "claude-sonnet-4-6");
  });

  it("callAnthropic passes through dotted-version model ids with and without anthropic/ prefix", async () => {
    let capturedModel: string | undefined;
    const mockClient = {
      messages: {
        create: async (params: { model: string }) => {
          capturedModel = params.model;
          return {
            model: params.model,
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: "end_turn",
          };
        },
      },
    } as unknown as Anthropic;

    // Without prefix
    await callAnthropic(
      [{ role: "user", content: "Hi" }],
      "System",
      { anthropicClient: mockClient, model: "claude-sonnet-4.6-20260218" }
    );
    assert.equal(capturedModel, "claude-sonnet-4.6-20260218");

    // With anthropic/ prefix
    await callAnthropic(
      [{ role: "user", content: "Hi" }],
      "System",
      { anthropicClient: mockClient, model: "anthropic/claude-sonnet-4.6-20260218" }
    );
    assert.equal(capturedModel, "claude-sonnet-4.6-20260218");
  });

  it("chat defaults to openrouter/openai/gpt-5.4-mini (strips to openai/gpt-5.4-mini for OpenRouter API)", async () => {
    let capturedModel: string | undefined;
    const mockClient = {
      chat: {
        completions: {
          create: async (params: { model: string }) => {
            capturedModel = params.model;
            return mockOpenAiChatResponse(params.model);
          },
        },
      },
    } as unknown as OpenAI;

    await chat([{ role: "user", content: "Hi" }], "System", {
      openRouterClient: mockClient,
    });

    assert.equal(capturedModel, "openai/gpt-5.4-mini");
  });
});

describe("chat — Anthropic alias abort", () => {
  const originalTimeout = process.env.LLM_TIMEOUT_MS;
  const originalCacheTtl = process.env.ANTHROPIC_MODEL_CACHE_TTL_MS;

  afterEach(() => {
    if (originalTimeout === undefined) delete process.env.LLM_TIMEOUT_MS;
    else process.env.LLM_TIMEOUT_MS = originalTimeout;
    if (originalCacheTtl === undefined) delete process.env.ANTHROPIC_MODEL_CACHE_TTL_MS;
    else process.env.ANTHROPIC_MODEL_CACHE_TTL_MS = originalCacheTtl;
  });

  it("rejects the prompt when the caller aborts during alias resolution", { timeout: 500 }, async () => {
    process.env.LLM_TIMEOUT_MS = "5000";
    process.env.ANTHROPIC_MODEL_CACHE_TTL_MS = "0";
    const controller = new AbortController();
    let createCalls = 0;
    const mockClient = {
      models: {
        list: async (
          _params?: unknown,
          options?: { signal?: AbortSignal }
        ) => {
          const signal = options?.signal;
          await new Promise<void>((_resolve, reject) => {
            const abort = (): void => {
              reject(new DOMException("The operation was aborted", "AbortError"));
            };
            if (signal?.aborted) {
              abort();
              return;
            }
            signal?.addEventListener("abort", abort, { once: true });
          });
          return { data: [{ id: "claude-haiku-4-5" }] };
        },
      },
      messages: {
        create: async () => {
          createCalls += 1;
          return {
            model: "claude-haiku-4-5",
            content: [{ type: "text", text: "should-not-send" }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: "end_turn",
          };
        },
      },
    } as unknown as Anthropic;

    const pending = chat([{ role: "user", content: "Hi" }], "System", {
      model: "anthropic/haiku",
      anthropicClient: mockClient,
      signal: controller.signal,
    });
    controller.abort();

    await assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof DOMException);
      assert.equal(err.name, "AbortError");
      return true;
    });
    assert.equal(createCalls, 0);
  });
});
