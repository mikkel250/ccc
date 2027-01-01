import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { format } from "node:util";
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import type { GoogleGenAI } from "@google/genai";
import {
  chat,
  type ChatOptions,
  callOpenRouter,
  describeChatFailure,
  detectProvider,
  dispatchProvider,
  isLlmServiceError,
} from "../app/api/lib/llm";
import { langfuseTracer } from "../app/api/lib/tracers/langfuse";
import { langsmithTracer } from "../app/api/lib/tracers/langsmith";
import type { TracePayload } from "../app/api/lib/tracers/tracer";
import { parseVerify } from "../app/api/lib/cv-pipeline/parse";

function mockOpenAiChatResponse(content: string, model: string) {
  return {
    model,
    usage: {
      prompt_tokens: 1,
      completion_tokens: 1,
      total_tokens: 2,
    },
    choices: [
      {
        message: { content },
        finish_reason: "stop",
      },
    ],
  };
}

function createCapturingOpenRouterClient(
  onCreate?: (params: Record<string, unknown>) => void
) {
  return {
    chat: {
      completions: {
        create: async (params: Record<string, unknown>) => {
          onCreate?.(params);
          return mockOpenAiChatResponse(
            "routed",
            String(params.model ?? "openai/gpt-4o")
          );
        },
      },
    },
  } as unknown as OpenAI;
}

describe("detectProvider + dispatchProvider", () => {
  const originalOpenRouterKey = process.env.OPENROUTER_API_KEY;
  const originalDeepSeekKey = process.env.DEEPSEEK_API_KEY;
  const originalGoogleKey = process.env.GOOGLE_API_KEY;
  const originalOpenAiKey = process.env.OPENAI_API_KEY;

  afterEach(() => {
    if (originalOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = originalOpenRouterKey;
    if (originalDeepSeekKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = originalDeepSeekKey;
    if (originalGoogleKey === undefined) delete process.env.GOOGLE_API_KEY;
    else process.env.GOOGLE_API_KEY = originalGoogleKey;
    if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalOpenAiKey;
  });

  it('maps deepseek/deepseek-v4-pro to "deepseek" provider', () => {
    assert.equal(detectProvider("deepseek/deepseek-v4-pro"), "deepseek");
  });

  it("maps openrouter/openai/gpt-4o to openrouter provider", () => {
    assert.equal(detectProvider("openrouter/openai/gpt-4o"), "openrouter");
  });

  it("maps anthropic/sonnet to anthropic provider", () => {
    assert.equal(detectProvider("anthropic/sonnet"), "anthropic");
  });

  it("maps openai/gpt-4o to openai provider", () => {
    assert.equal(detectProvider("openai/gpt-4o"), "openai");
  });

  it("dispatchProvider routes openrouter through callOpenRouter and strips prefix", async () => {
    let capturedModel: string | undefined;
    const mockClient = createCapturingOpenRouterClient((params) => {
      capturedModel = String(params.model);
    });

    process.env.OPENROUTER_API_KEY = "test-key";
    const response = await dispatchProvider(
      "openrouter",
      [{ role: "user", content: "Hi" }],
      "System",
      { model: "openrouter/openai/gpt-4o", openRouterClient: mockClient }
    );
    assert.equal(response.content, "routed");
    assert.equal(capturedModel, "openai/gpt-4o");
  });

  it("dispatchProvider routes deepseek through callDeepSeek and strips prefix", async () => {
    let capturedModel: string | undefined;
    const mockClient = {
      chat: {
        completions: {
          create: async (params: { model: string }) => {
            capturedModel = params.model;
            return mockOpenAiChatResponse("deepseek response", params.model);
          },
        },
      },
    } as unknown as OpenAI;

    const response = await dispatchProvider(
      "deepseek",
      [{ role: "user", content: "Hi" }],
      "System",
      { model: "deepseek/deepseek-v4-pro", deepseekClient: mockClient }
    );

    assert.equal(response.content, "deepseek response");
    assert.equal(capturedModel, "deepseek-v4-pro");
  });

  it("dispatchProvider routes anthropic through callAnthropic and strips prefix", async () => {
    let capturedModel: string | undefined;
    const mockClient = {
      messages: {
        create: async (params: { model: string }) => {
          capturedModel = params.model;
          return {
            model: params.model,
            content: [{ type: "text", text: "anthropic response" }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: "end_turn",
          };
        },
      },
    } as unknown as Anthropic;

    const response = await dispatchProvider(
      "anthropic",
      [{ role: "user", content: "Hi" }],
      "System",
      {
        model: "anthropic/claude-sonnet-4-6",
        anthropicClient: mockClient,
      }
    );

    assert.equal(response.content, "anthropic response");
    assert.equal(capturedModel, "claude-sonnet-4-6");
  });

  it("dispatchProvider rejects google when GOOGLE_API_KEY is missing", async () => {
    delete process.env.GOOGLE_API_KEY;
    await assert.rejects(
      () =>
        dispatchProvider(
          "google",
          [{ role: "user", content: "Hi" }],
          "System",
          { model: "google/gemini-2.5-pro" }
        ),
      /GOOGLE_API_KEY is not configured/
    );
  });

  it("dispatchProvider routes openai through callOpenAI and strips prefix", async () => {
    let capturedModel: string | undefined;
    const mockClient = {
      chat: {
        completions: {
          create: async (params: { model: string; messages: unknown[] }) => {
            capturedModel = params.model;
            return mockOpenAiChatResponse("openai response", params.model);
          },
        },
      },
    } as unknown as OpenAI;

    process.env.OPENAI_API_KEY = "test-key";
    const response = await dispatchProvider(
      "openai",
      [{ role: "user", content: "Hi" }],
      "System",
      { model: "openai/gpt-4o", openaiClient: mockClient }
    );
    assert.equal(response.content, "openai response");
    assert.equal(capturedModel, "gpt-4o");
  });

  it("detectProvider throws on model string with no provider prefix", () => {
    assert.throws(
      () => detectProvider("gpt-4o"),
      /Invalid model string|unknown provider|invalid|provider/i
    );
  });

  it("dispatchProvider throws when OPENROUTER_API_KEY is missing", async () => {
    delete process.env.OPENROUTER_API_KEY;
    await assert.rejects(
      () =>
        dispatchProvider(
          "openrouter",
          [{ role: "user", content: "Hi" }],
          "System",
          { model: "openrouter/openai/gpt-4o" }
        ),
      /OPENROUTER_API_KEY is not configured/
    );
  });
});

describe("callOpenRouter — openRouterFlex", () => {
  const originalKey = process.env.OPENROUTER_API_KEY;
  const originalFlex = process.env.OPENROUTER_FLEX_ENABLED;

  afterEach(() => {
    if (originalKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = originalKey;
    if (originalFlex === undefined) delete process.env.OPENROUTER_FLEX_ENABLED;
    else process.env.OPENROUTER_FLEX_ENABLED = originalFlex;
  });

  it("sets service_tier flex by default", async () => {
    let capturedParams: Record<string, unknown> | undefined;
    const mockClient = createCapturingOpenRouterClient((params) => {
      capturedParams = params;
    });

    await callOpenRouter(
      [{ role: "user", content: "Hi" }],
      "System",
      { model: "openai/gpt-5.4-mini", openRouterClient: mockClient }
    );

    assert.equal(capturedParams?.service_tier, "flex");
  });

  it("omits flex tier when openRouterFlex is false", async () => {
    let capturedParams: Record<string, unknown> | undefined;
    const mockClient = createCapturingOpenRouterClient((params) => {
      capturedParams = params;
    });

    await callOpenRouter(
      [{ role: "user", content: "Hi" }],
      "System",
      {
        model: "openai/gpt-5.4-mini",
        openRouterFlex: false,
        openRouterClient: mockClient,
      }
    );

    assert.equal(capturedParams?.service_tier, undefined);
  });

  it("omits flex tier when OPENROUTER_FLEX_ENABLED is false", async () => {
    process.env.OPENROUTER_FLEX_ENABLED = "false";
    let capturedParams: Record<string, unknown> | undefined;
    const mockClient = createCapturingOpenRouterClient((params) => {
      capturedParams = params;
    });

    await callOpenRouter(
      [{ role: "user", content: "Hi" }],
      "System",
      { model: "openai/gpt-5.4-mini", openRouterClient: mockClient }
    );

    assert.equal(capturedParams?.service_tier, undefined);
  });

  it("sets service_tier flex for OpenRouter Google models", async () => {
    let capturedParams: Record<string, unknown> | undefined;
    const mockClient = createCapturingOpenRouterClient((params) => {
      capturedParams = params;
    });

    await callOpenRouter(
      [{ role: "user", content: "Hi" }],
      "System",
      {
        model: "google/gemini-3.1-pro-preview",
        openRouterClient: mockClient,
      }
    );

    assert.equal(capturedParams?.service_tier, "flex");
  });

  it("omits service_tier for OpenRouter DeepSeek (no flex endpoints)", async () => {
    let capturedParams: Record<string, unknown> | undefined;
    const mockClient = createCapturingOpenRouterClient((params) => {
      capturedParams = params;
    });

    await callOpenRouter(
      [{ role: "user", content: "Hi" }],
      "System",
      {
        model: "deepseek/deepseek-v4-pro",
        openRouterFlex: true,
        openRouterClient: mockClient,
      }
    );

    assert.equal(capturedParams?.service_tier, undefined);
  });

  it("omits service_tier for other OpenRouter vendors even when flex is enabled", async () => {
    let capturedParams: Record<string, unknown> | undefined;
    const mockClient = createCapturingOpenRouterClient((params) => {
      capturedParams = params;
    });

    await callOpenRouter(
      [{ role: "user", content: "Hi" }],
      "System",
      {
        model: "qwen/qwen3.7-max",
        openRouterFlex: true,
        openRouterClient: mockClient,
      }
    );

    assert.equal(capturedParams?.service_tier, undefined);
  });
});

describe("dispatchProvider — service_tier stays on OpenRouter transport", () => {
  it("does not send service_tier on direct OpenAI even when openRouterFlex is true", async () => {
    let capturedParams: Record<string, unknown> | undefined;
    const mockClient = createCapturingOpenRouterClient((params) => {
      capturedParams = params;
    });

    await dispatchProvider("openai", [{ role: "user", content: "Hi" }], "System", {
      model: "openai/gpt-4o",
      openRouterFlex: true,
      openaiClient: mockClient,
    });

    assert.equal(capturedParams?.service_tier, undefined);
  });

  it("does not send service_tier on direct DeepSeek even when openRouterFlex is true", async () => {
    let capturedParams: Record<string, unknown> | undefined;
    const mockClient = createCapturingOpenRouterClient((params) => {
      capturedParams = params;
    });

    await dispatchProvider(
      "deepseek",
      [{ role: "user", content: "Hi" }],
      "System",
      {
        model: "deepseek/deepseek-v4-pro",
        openRouterFlex: true,
        deepseekClient: mockClient,
      }
    );

    assert.equal(capturedParams?.service_tier, undefined);
  });

  it("sends service_tier flex through dispatchProvider for openrouter/openai", async () => {
    let capturedParams: Record<string, unknown> | undefined;
    const mockClient = createCapturingOpenRouterClient((params) => {
      capturedParams = params;
    });

    await dispatchProvider(
      "openrouter",
      [{ role: "user", content: "Hi" }],
      "System",
      {
        model: "openrouter/openai/gpt-5.4-mini",
        openRouterClient: mockClient,
      }
    );

    assert.equal(capturedParams?.service_tier, "flex");
    assert.equal(capturedParams?.model, "openai/gpt-5.4-mini");
  });
});

describe("chat — no fallback retry", () => {
  const originalOpenRouterKey = process.env.OPENROUTER_API_KEY;

  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = "test-key";
  });

  afterEach(() => {
    if (originalOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = originalOpenRouterKey;
  });

  it("throws on failure without retrying another provider", async () => {
    let callCount = 0;
    const mockClient = {
      chat: {
        completions: {
          create: async () => {
            callCount += 1;
            throw new Error("OpenRouter service unavailable");
          },
        },
      },
    } as unknown as OpenAI;

    await assert.rejects(
      () =>
        chat(
          [{ role: "user", content: "Hi" }],
          "System",
          {
            model: "openrouter/openai/gpt-4o",
            openRouterClient: mockClient,
          }
        ),
      /OpenRouter service unavailable/
    );
    assert.equal(callCount, 1, "chat must not retry with a second provider");
  });
});

describe("chat — redactFailureText", () => {
  const originalOpenRouterKey = process.env.OPENROUTER_API_KEY;
  const MARKER = "PROMPT-ECHO-MARKER-7731";
  const MODEL = "openrouter/openai/gpt-4o";

  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = "test-key";
  });

  afterEach(() => {
    if (originalOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = originalOpenRouterKey;
  });

  /** Everything written to the console while `work` runs, and what it threw. */
  async function capture(work: () => Promise<unknown>): Promise<{ logged: string; error: unknown }> {
    const original = { log: console.log, warn: console.warn, error: console.error, info: console.info };
    const lines: string[] = [];
    // The same formatting the console applies, so `%s` placeholders and error stacks are seen as printed.
    const record = (...args: unknown[]): void => {
      lines.push(format(...args));
    };
    console.log = record;
    console.warn = record;
    console.error = record;
    console.info = record;
    let error: unknown;
    try {
      await work();
    } catch (caught) {
      error = caught;
    } finally {
      Object.assign(console, original);
    }
    return { logged: lines.join("\n"), error };
  }

  /** A gateway answer with no choices and an error that echoes the prompt back. */
  const echoingGateway = {
    chat: { completions: { create: async () => ({ error: { message: `Invalid request near: ${MARKER}`, code: 400 } }) } },
  } as unknown as OpenAI;

  const throwingGateway = {
    chat: {
      completions: {
        create: async () => {
          throw Object.assign(new TypeError(`upstream rejected input: ${MARKER}`), { status: 502 });
        },
      },
    },
  } as unknown as OpenAI;

  it("logs only provider, model, status and error class when set, whatever the provider said", async () => {
    for (const client of [echoingGateway, throwingGateway]) {
      const { logged, error } = await capture(() =>
        chat([{ role: "user", content: `private ${MARKER}` }], "System", { model: MODEL, openRouterClient: client, redactFailureText: true })
      );
      assert.ok(error instanceof Error, "the call still fails");
      assert.doesNotMatch(logged, new RegExp(MARKER));
      assert.match(logged, /openrouter failed: model=openrouter\/openai\/gpt-4o status=(none|502) error=(Error|TypeError)/);
    }
  });

  it("leaves the thrown error as it was, so the caller can still classify it", async () => {
    const { error } = await capture(() =>
      chat([{ role: "user", content: "Hi" }], "System", { model: MODEL, openRouterClient: throwingGateway, redactFailureText: true })
    );
    assert.ok(error instanceof TypeError);
    assert.equal(Reflect.get(error, "status"), 502);
  });

  it("keeps the provider's text out of the Anthropic model-list warning too", async () => {
    let listed = 0;
    const anthropicClient = {
      models: {
        list: async () => {
          listed += 1;
          throw new Error(`model list refused: ${MARKER}`);
        },
      },
      messages: {
        create: async () => {
          throw new Error(`invalid request: ${MARKER}`);
        },
      },
    } as unknown as Anthropic;
    const { logged, error } = await capture(() =>
      chat([{ role: "user", content: "Hi" }], "System", { model: "anthropic/opus", anthropicClient, redactFailureText: true })
    );
    assert.ok(error instanceof Error);
    assert.equal(listed, 1, "the model list was asked, so the warning path ran");
    assert.match(logged, /models\.list\(\) failed/);
    assert.doesNotMatch(logged, new RegExp(MARKER));
  });

  it("keeps logging the provider's message for callers that do not set it", async () => {
    const { logged } = await capture(() =>
      chat([{ role: "user", content: "Hi" }], "System", { model: MODEL, openRouterClient: echoingGateway })
    );
    assert.match(logged, new RegExp(`openrouter failed: .*${MARKER}`));
  });

  /** Names a provider's error could carry. Only the first is a class the code knows. */
  const HOSTILE_NAMES: unknown[] = [
    "InventedPrivateClient7731",
    "PROMPTECHOMARKER7731",
    `Error ${MARKER}`,
    "error",
    "",
    7731,
    { toString: () => MARKER },
  ];

  function gatewayThrowing(error: unknown): OpenAI {
    return {
      chat: {
        completions: {
          create: async () => {
            throw error;
          },
        },
      },
    } as unknown as OpenAI;
  }

  it("logs an error class only when it is one of a fixed list, and the word other for any other name", async () => {
    for (const name of HOSTILE_NAMES) {
      const thrown = Object.assign(new Error(`refused: ${MARKER}`), { name, status: 400 });
      const { logged, error } = await capture(() =>
        chat([{ role: "user", content: "Hi" }], "System", { model: MODEL, openRouterClient: gatewayThrowing(thrown), redactFailureText: true })
      );
      assert.equal(error, thrown, "the call still fails with the provider's own error");
      assert.match(logged, /openrouter failed: model=openrouter\/openai\/gpt-4o status=400 error=other$/m, `name ${String(name)}`);
      assert.doesNotMatch(logged, /InventedPrivateClient|PROMPT-?ECHO-?MARKER|7731/i);
    }
    const known = Object.assign(new RangeError("x"), { status: 500 });
    const { logged } = await capture(() =>
      chat([{ role: "user", content: "Hi" }], "System", { model: MODEL, openRouterClient: gatewayThrowing(known), redactFailureText: true })
    );
    assert.match(logged, /status=500 error=RangeError$/m);
  });

  it("gives the Anthropic model-list warning a fixed class too, whatever the error is called", async () => {
    for (const name of HOSTILE_NAMES) {
      const anthropicClient = {
        models: {
          list: async () => {
            throw Object.assign(new Error("model list refused"), { name });
          },
        },
        messages: {
          create: async () => {
            throw new Error("invalid request");
          },
        },
      } as unknown as Anthropic;
      const { logged } = await capture(() =>
        chat([{ role: "user", content: "Hi" }], "System", { model: "anthropic/haiku", anthropicClient, redactFailureText: true })
      );
      assert.match(logged, /models\.list\(\) failed .*Reason: other$/m, `name ${String(name)}`);
      assert.doesNotMatch(logged, /InventedPrivateClient|PROMPT-?ECHO-?MARKER|7731/i);
    }
  });

  it("logs the same fixed fields for the cli provider", async () => {
    const saved = process.env.CLI_PROVIDERS_ENABLED;
    delete process.env.CLI_PROVIDERS_ENABLED;
    try {
      const { logged, error } = await capture(() =>
        chat([{ role: "user", content: `private ${MARKER}` }], `system ${MARKER}`, { model: "cli/claude/opus", redactFailureText: true })
      );
      assert.ok(error instanceof Error, "the cli provider is off, so the call fails");
      assert.match(logged, /cli failed: model=cli\/claude\/opus status=none error=CliProviderError$/m);
      assert.doesNotMatch(logged, new RegExp(MARKER));
    } finally {
      if (saved !== undefined) process.env.CLI_PROVIDERS_ENABLED = saved;
    }
  });

  describe("a Google answer with no text", () => {
    const originalGoogleKey = process.env.GOOGLE_API_KEY;

    beforeEach(() => {
      process.env.GOOGLE_API_KEY = "test-google-key";
    });

    afterEach(() => {
      if (originalGoogleKey === undefined) delete process.env.GOOGLE_API_KEY;
      else process.env.GOOGLE_API_KEY = originalGoogleKey;
    });

    function googleAnswering(response: unknown): GoogleGenAI {
      return { models: { generateContent: async () => response } } as unknown as GoogleGenAI;
    }

    const NAMED = "InventedPrivateClient7731";
    /** Every field of the answer that a provider fills with text of its own. */
    const hostileAnswers: unknown[] = [
      { text: "", responseId: NAMED, candidates: [] },
      { text: "", modelVersion: NAMED, candidates: [] },
      { text: "", promptFeedback: { blockReason: NAMED } },
      { text: "", candidates: [{ index: 0, finishReason: NAMED }] },
      { text: "", candidates: [{ index: NAMED, finishReason: "STOP" }] },
      { text: "", candidates: [], usageMetadata: { promptTokenCount: NAMED, candidatesTokenCount: NAMED, totalTokenCount: NAMED } },
      { text: "", candidates: NAMED, promptFeedback: NAMED, usageMetadata: NAMED },
    ];

    it("logs counts and known words only when set, never an id, a version or a reason the provider wrote", async () => {
      for (const [position, answer] of hostileAnswers.entries()) {
        const { logged, error } = await capture(() =>
          chat([{ role: "user", content: "Hi" }], "System", { model: "google/gemini-2.5-flash", googleClient: googleAnswering(answer), redactFailureText: true })
        );
        assert.ok(error instanceof Error, "the call still fails");
        assert.match(logged, /Google empty content response: candidateCount=\d+ /, `answer ${position}`);
        assert.doesNotMatch(logged, /InventedPrivateClient|7731/, `answer ${position}`);
      }
    });

    it("still says how the answer ended and why it was blocked, in the provider's known words", async () => {
      const answer = {
        text: "",
        responseId: NAMED,
        candidates: [{ index: 0, finishReason: "SAFETY" }, { index: 1, finishReason: "MAX_TOKENS" }],
        promptFeedback: { blockReason: "PROHIBITED_CONTENT" },
        usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 0, totalTokenCount: 1200 },
      };
      const { logged } = await capture(() =>
        chat([{ role: "user", content: "Hi" }], "System", { model: "google/gemini-2.5-flash", googleClient: googleAnswering(answer), redactFailureText: true })
      );
      assert.match(
        logged,
        /Google empty content response: candidateCount=2 finishReasons=\[SAFETY,MAX_TOKENS\] blockReason=PROHIBITED_CONTENT promptTokens=1200,candidatesTokens=0,totalTokens=1200$/m
      );
    });

    it("keeps the id and the version in the line for callers that do not set it", async () => {
      const { logged } = await capture(() =>
        chat([{ role: "user", content: "Hi" }], "System", { model: "google/gemini-2.5-flash", googleClient: googleAnswering(hostileAnswers[0]) })
      );
      assert.match(logged, new RegExp(`responseId=${NAMED}`));
    });
  });

  describe("what the tracers are given and what they log", () => {
    afterEach(() => {
      mock.restoreAll();
    });

    /** An answer whose every provider-written field holds the marker. */
    const hostileSuccess = {
      chat: {
        completions: {
          create: async () => ({
            model: MARKER,
            usage: { prompt_tokens: 12, completion_tokens: 3.5, total_tokens: Number.NaN },
            choices: [{ message: { content: `answer ${MARKER}` }, finish_reason: MARKER }],
          }),
        },
      },
    } as unknown as OpenAI;

    it("hands the tracers whole numbers and the caller's own settings only, on success and on failure", async () => {
      const payloads: TracePayload[] = [];
      mock.method(langsmithTracer, "record", async (payload: TracePayload) => {
        payloads.push(payload);
      });
      mock.method(langfuseTracer, "record", async (payload: TracePayload) => {
        payloads.push(payload);
      });
      const thrown = Object.assign(new Error(`refused: ${MARKER}`), { name: MARKER });
      const response = await chat([{ role: "user", content: `private ${MARKER}` }], `system ${MARKER}`, {
        model: MODEL,
        openRouterClient: hostileSuccess,
        redactFailureText: true,
        source: "cv-pipeline:plan",
      });
      await capture(() =>
        chat([{ role: "user", content: `private ${MARKER}` }], `system ${MARKER}`, { model: MODEL, openRouterClient: gatewayThrowing(thrown), redactFailureText: true })
      );
      assert.equal(response.content, `answer ${MARKER}`, "the caller still gets the whole answer");
      assert.equal(payloads.length, 4);
      for (const payload of payloads) {
        assert.doesNotMatch(JSON.stringify(payload), new RegExp(MARKER));
        assert.equal(payload.model, MODEL);
      }
      assert.deepEqual(payloads[0].response.usage, { promptTokens: 12, completionTokens: 0, totalTokens: 0 });
    });

    it("gives a tracer that fails a fixed class in the log, not its error", async () => {
      for (const name of ["InventedPrivateClient7731", `Error ${MARKER}`]) {
        const failing = async (): Promise<void> => {
          throw Object.assign(new Error(`trace export refused: ${MARKER}`), { name });
        };
        mock.method(langsmithTracer, "record", failing);
        mock.method(langfuseTracer, "record", failing);
        const { logged } = await capture(async () => {
          await chat([{ role: "user", content: "Hi" }], "System", { model: MODEL, openRouterClient: createCapturingOpenRouterClient(), redactFailureText: true });
          await new Promise((resolve) => setImmediate(resolve));
        });
        assert.match(logged, /Trace failed \(langsmith\): other$/m);
        assert.match(logged, /Trace failed \(langfuse\): other$/m);
        assert.doesNotMatch(logged, /InventedPrivateClient|PROMPT-ECHO-MARKER|7731/);
        mock.restoreAll();
      }
    });
  });
});

describe("describeChatFailure", () => {
  const MARKER = "PROMPT-ECHO-MARKER-7731";

  it("is the error's own message by default", () => {
    assert.equal(describeChatFailure(new Error(`boom ${MARKER}`), "a/b", false), `boom ${MARKER}`);
    assert.equal(describeChatFailure("plain text", "a/b", false), "plain text");
  });

  it("is fixed fields only when redacting, including for a hostile error name or status", () => {
    assert.equal(describeChatFailure(Object.assign(new RangeError(MARKER), { status: 429 }), "a/b", true), "model=a/b status=429 error=RangeError");
    assert.equal(describeChatFailure(MARKER, "a/b", true), "model=a/b status=none error=string");
    const hostile = Object.assign(new Error("x"), { name: `Error ${MARKER}`, status: MARKER });
    assert.equal(describeChatFailure(hostile, "a/b", true), "model=a/b status=none error=other");
    const named = Object.assign(new Error("x"), { name: "InventedPrivateClient", status: 12.5 });
    assert.equal(describeChatFailure(named, "a/b", true), "model=a/b status=none error=other");
  });
});

describe("chat — LLM_TIMEOUT_MS", () => {
  const originalOpenRouterKey = process.env.OPENROUTER_API_KEY;
  const originalTimeout = process.env.LLM_TIMEOUT_MS;

  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = "test-key";
    process.env.LLM_TIMEOUT_MS = "30";
  });

  afterEach(() => {
    if (originalOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = originalOpenRouterKey;
    if (originalTimeout === undefined) delete process.env.LLM_TIMEOUT_MS;
    else process.env.LLM_TIMEOUT_MS = originalTimeout;
  });

  function hungClientIgnoringAbort() {
    return {
      chat: {
        completions: {
          create: async () => new Promise(() => {}),
        },
      },
    } as unknown as OpenAI;
  }

  function hungClientHonoringAbort() {
    return {
      chat: {
        completions: {
          create: async (
            _body: unknown,
            requestOptions?: { signal?: AbortSignal }
          ) => {
            const signal = requestOptions?.signal;
            await hangUntilAbort(signal, true);
            return mockOpenAiChatResponse("late", "openai/gpt-4o");
          },
        },
      },
    } as unknown as OpenAI;
  }

  function hangUntilAbort(signal: AbortSignal | undefined, honor: boolean): Promise<never> {
    if (!honor) return new Promise(() => {});
    return new Promise((_resolve, reject) => {
      const abort = () => {
        reject(new DOMException("The operation was aborted", "AbortError"));
      };
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  function trackAbortListeners(signal: AbortSignal): { added: number; removed: number } {
    const counts = { added: 0, removed: 0 };
    const add = signal.addEventListener.bind(signal);
    const rem = signal.removeEventListener.bind(signal);
    Object.defineProperty(signal, "addEventListener", {
      configurable: true,
      value: (
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions
      ) => {
        if (type === "abort") counts.added += 1;
        return add(type, listener, options);
      },
    });
    Object.defineProperty(signal, "removeEventListener", {
      configurable: true,
      value: (
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | EventListenerOptions
      ) => {
        if (type === "abort") counts.removed += 1;
        return rem(type, listener, options);
      },
    });
    return counts;
  }

  function assertAbortListenersReleased(counts: { added: number; removed: number }): void {
    assert.ok(counts.added > 0, "expected abort listeners to be registered");
    assert.equal(counts.removed, counts.added);
  }

  function assertTimedOut(err: unknown): boolean {
    assert.ok(err instanceof Error);
    assert.match(err.message, /timed out after 30ms/i);
    assert.equal(isLlmServiceError(err.message), true);
    return true;
  }

  function assertCombinedSignal(
    received: AbortSignal | undefined,
    caller: AbortSignal
  ): asserts received is AbortSignal {
    assert.ok(received, "provider received an abort signal");
    assert.notEqual(received, caller);
    assert.equal(received.aborted, true);
    assert.equal(caller.aborted, false);
  }

  it("aborts a hung provider that ignores AbortSignal", { timeout: 500 }, async () => {
    await assert.rejects(
      () =>
        chat([{ role: "user", content: "Hi" }], "System", {
          model: "openrouter/openai/gpt-4o",
          openRouterClient: hungClientIgnoringAbort(),
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /timed out after 30ms/i);
        assert.equal(isLlmServiceError(err.message), true);
        return true;
      }
    );
  });

  it("aborts a hung provider that honors AbortSignal", { timeout: 500 }, async () => {
    await assert.rejects(
      () =>
        chat([{ role: "user", content: "Hi" }], "System", {
          model: "openrouter/openai/gpt-4o",
          openRouterClient: hungClientHonoringAbort(),
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /timed out after 30ms/i);
        assert.equal(isLlmServiceError(err.message), true);
        return true;
      }
    );
  });

  it("does not rewrite a caller abort as an LLM timeout", { timeout: 500 }, async () => {
    process.env.LLM_TIMEOUT_MS = "5000";
    const controller = new AbortController();
    const pending = chat([{ role: "user", content: "Hi" }], "System", {
      model: "openrouter/openai/gpt-4o",
      openRouterClient: hungClientHonoringAbort(),
      signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof DOMException);
      assert.equal(err.name, "AbortError");
      assert.doesNotMatch(err.message, /timed out/i);
      return true;
    });
  });

  it("fails closed on caller abort even when the provider ignores AbortSignal", { timeout: 500 }, async () => {
    process.env.LLM_TIMEOUT_MS = "5000";
    const controller = new AbortController();
    const pending = chat([{ role: "user", content: "Hi" }], "System", {
      model: "openrouter/openai/gpt-4o",
      openRouterClient: hungClientIgnoringAbort(),
      signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof DOMException);
      assert.equal(err.name, "AbortError");
      assert.doesNotMatch(err.message, /timed out/i);
      return true;
    });
  });

  it("releases caller and combined abort listeners after successful chats reuse the same signal", async () => {
    process.env.LLM_TIMEOUT_MS = "5000";
    const controller = new AbortController();
    const callerCounts = trackAbortListeners(controller.signal);
    const combinedCounts: Array<{ added: number; removed: number }> = [];
    const client = {
      chat: {
        completions: {
          create: async (
            _body: unknown,
            requestOptions?: { signal?: AbortSignal }
          ) => {
            const providerSignal = requestOptions?.signal;
            assert.ok(providerSignal);
            assert.notEqual(providerSignal, controller.signal);
            combinedCounts.push(trackAbortListeners(providerSignal));
            return mockOpenAiChatResponse("routed", "openai/gpt-4o");
          },
        },
      },
    } as unknown as OpenAI;

    for (let i = 0; i < 3; i++) {
      await chat([{ role: "user", content: "Hi" }], "System", {
        model: "openrouter/openai/gpt-4o",
        openRouterClient: client,
        signal: controller.signal,
      });
    }

    assert.equal(callerCounts.added, 3);
    assertAbortListenersReleased(callerCounts);
    assert.equal(combinedCounts.length, 3);
    for (const counts of combinedCounts) assertAbortListenersReleased(counts);
  });

  it("releases caller and combined abort listeners after a timeout", { timeout: 500 }, async () => {
    const controller = new AbortController();
    const callerCounts = trackAbortListeners(controller.signal);
    let providerSignal: AbortSignal | undefined;
    let combinedCounts: { added: number; removed: number } | undefined;
    const client = {
      chat: {
        completions: {
          create: async (
            _body: unknown,
            requestOptions?: { signal?: AbortSignal }
          ) => {
            providerSignal = requestOptions?.signal;
            assert.ok(providerSignal);
            assert.notEqual(providerSignal, controller.signal);
            combinedCounts = trackAbortListeners(providerSignal);
            return hangUntilAbort(providerSignal, false);
          },
        },
      },
    } as unknown as OpenAI;

    await assert.rejects(
      () =>
        chat([{ role: "user", content: "Hi" }], "System", {
          model: "openrouter/openai/gpt-4o",
          openRouterClient: client,
          signal: controller.signal,
        }),
      assertTimedOut
    );

    assertCombinedSignal(providerSignal, controller.signal);
    assert.ok(combinedCounts);
    assertAbortListenersReleased(callerCounts);
    assertAbortListenersReleased(combinedCounts);
  });

  it("releases caller and combined abort listeners after provider rejection", async () => {
    process.env.LLM_TIMEOUT_MS = "5000";
    const controller = new AbortController();
    const callerCounts = trackAbortListeners(controller.signal);
    let combinedCounts: { added: number; removed: number } | undefined;
    const client = {
      chat: {
        completions: {
          create: async (
            _body: unknown,
            requestOptions?: { signal?: AbortSignal }
          ) => {
            const providerSignal = requestOptions?.signal;
            assert.ok(providerSignal);
            assert.notEqual(providerSignal, controller.signal);
            combinedCounts = trackAbortListeners(providerSignal);
            throw new Error("provider rejected");
          },
        },
      },
    } as unknown as OpenAI;

    await assert.rejects(
      () =>
        chat([{ role: "user", content: "Hi" }], "System", {
          model: "openrouter/openai/gpt-4o",
          openRouterClient: client,
          signal: controller.signal,
        }),
      /provider rejected/
    );

    assert.equal(controller.signal.aborted, false);
    assert.ok(combinedCounts);
    assertAbortListenersReleased(callerCounts);
    assertAbortListenersReleased(combinedCounts);
  });

  it("fails closed when the caller signal is already aborted", { timeout: 500 }, async () => {
    process.env.LLM_TIMEOUT_MS = "5000";
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () =>
        chat([{ role: "user", content: "Hi" }], "System", {
          model: "openrouter/openai/gpt-4o",
          openRouterClient: hungClientIgnoringAbort(),
          signal: controller.signal,
        }),
      (err: unknown) => {
        assert.ok(err instanceof DOMException);
        assert.equal(err.name, "AbortError");
        assert.doesNotMatch(err.message, /timed out/i);
        return true;
      }
    );
  });

  function openAiSignalClient(
    honor: boolean,
    capture: (signal: AbortSignal | undefined) => void
  ) {
    return {
      chat: {
        completions: {
          create: async (
            _body: unknown,
            requestOptions?: { signal?: AbortSignal }
          ) => {
            capture(requestOptions?.signal);
            return hangUntilAbort(requestOptions?.signal, honor);
          },
        },
      },
    } as unknown as OpenAI;
  }

  // DeepSeek shares OpenRouter's `{ signal }` request option, but callDeepSeek
  // forwards that signal on its own. Anthropic uses messages.create's second
  // argument; Google uses config.abortSignal.
  const providerDispatches: Array<{
    name: string;
    chatOptions: (
      honor: boolean,
      capture: (signal: AbortSignal | undefined) => void
    ) => Parameters<typeof chat>[2];
  }> = [
    {
      name: "Anthropic",
      chatOptions: (honor, capture) => ({
        model: "anthropic/claude-sonnet-4-6",
        anthropicClient: {
          messages: {
            create: async (
              _body: unknown,
              requestOptions?: { signal?: AbortSignal }
            ) => {
              capture(requestOptions?.signal);
              return hangUntilAbort(requestOptions?.signal, honor);
            },
          },
        } as unknown as Anthropic,
      }),
    },
    {
      name: "Google",
      chatOptions: (honor, capture) => ({
        model: "google/gemini-2.5-pro",
        googleClient: {
          models: {
            generateContent: async (params: {
              config?: { abortSignal?: AbortSignal };
            }) => {
              capture(params.config?.abortSignal);
              return hangUntilAbort(params.config?.abortSignal, honor);
            },
          },
        } as unknown as GoogleGenAI,
      }),
    },
    {
      name: "DeepSeek",
      chatOptions: (honor, capture) => ({
        model: "deepseek/deepseek-v4-pro",
        deepseekClient: openAiSignalClient(honor, capture),
      }),
    },
  ];

  for (const providerCase of providerDispatches) {
    for (const honor of [false, true]) {
      it(
        `aborts a hung ${providerCase.name} call that ${honor ? "honors" : "ignores"} AbortSignal and passes the combined signal`,
        { timeout: 500 },
        async () => {
          const controller = new AbortController();
          let received: AbortSignal | undefined;
          await assert.rejects(
            () =>
              chat(
                [{ role: "user", content: "Hi" }],
                "System",
                {
                  ...providerCase.chatOptions(honor, (signal) => {
                    received = signal;
                  }),
                  signal: controller.signal,
                }
              ),
            assertTimedOut
          );
          assertCombinedSignal(received, controller.signal);
        }
      );
    }

    it(
      `aborts ${providerCase.name} through the combined signal when the caller aborts`,
      { timeout: 500 },
      async () => {
        process.env.LLM_TIMEOUT_MS = "5000";
        const controller = new AbortController();
        let received: AbortSignal | undefined;
        const pending = chat(
          [{ role: "user", content: "Hi" }],
          "System",
          {
            ...providerCase.chatOptions(true, (signal) => {
              received = signal;
            }),
            signal: controller.signal,
          }
        );
        controller.abort();
        await assert.rejects(pending, (err: unknown) => {
          assert.ok(err instanceof DOMException);
          assert.equal(err.name, "AbortError");
          assert.doesNotMatch(err.message, /timed out/i);
          return true;
        });
        assert.ok(received);
        assert.notEqual(received, controller.signal);
        assert.equal(received.aborted, true);
      }
    );
  }
});

describe("isLlmServiceError", () => {
  it("matches OpenRouter error messages", () => {
    assert.equal(
      isLlmServiceError("OPENROUTER_API_KEY is not configured"),
      true
    );
    assert.equal(isLlmServiceError("OpenRouter rate limit exceeded"), true);
  });

  it("matches DeepSeek error messages", () => {
    assert.equal(
      isLlmServiceError("DEEPSEEK_API_KEY is not configured"),
      true
    );
    assert.equal(isLlmServiceError("DeepSeek rate limit exceeded"), true);
  });

  it("matches transient upstream failures that name no provider", () => {
    assert.equal(isLlmServiceError("Request timed out."), true);
    assert.equal(
      isLlmServiceError("LLM request timed out after 300000ms"),
      true
    );
    assert.equal(isLlmServiceError("Connection error."), true);
    assert.equal(
      isLlmServiceError("429 Rate limit reached for gpt-4o"),
      true
    );
  });

  it("does not match unrelated errors", () => {
    assert.equal(isLlmServiceError("Validation failed"), false);
    assert.equal(
      isLlmServiceError("Rate limit policy document is outdated"),
      false
    );
    assert.equal(
      isLlmServiceError("curatorResponse.content is undefined"),
      false
    );
  });

  it("no longer matches removed All providers failed message", () => {
    assert.equal(isLlmServiceError("All LLM providers failed"), false);
  });
});

describe("chat — allTextBlocks", () => {
  const KEYS = ["OPENAI_API_KEY", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_API_KEY"] as const;
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of KEYS) {
      saved.set(key, process.env[key]);
      process.env[key] = "test-key";
    }
  });

  afterEach(() => {
    for (const key of KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /** A verifier's whole verdict, then a second block that takes it back. */
  const FIRST = '{"lines":[{"where":"cv.summary","supported":true}]}';
  const SECOND = '{"lines":[{"where":"cv.summary","supported":false,"quote":"led","reason":"The fact says he helped."}]}';
  const ASK: [{ role: "user"; content: string }[], string] = [[{ role: "user", content: "Hi" }], "System"];

  async function quietly<T>(run: () => Promise<T>): Promise<T> {
    const original = { log: console.log, warn: console.warn, error: console.error };
    console.log = console.warn = console.error = () => {};
    try {
      return await run();
    } finally {
      Object.assign(console, original);
    }
  }

  /** Each provider answering with more than one block of text; `first` is what a caller got before. */
  const providers: { name: string; options: ChatOptions; first: string | null }[] = [
    {
      name: "Anthropic, two text blocks",
      first: FIRST,
      options: {
        model: "anthropic/claude-haiku-4-5-20251001",
        anthropicClient: {
          messages: {
            create: async () => ({
              model: "claude-haiku-4-5-20251001",
              content: [{ type: "text", text: FIRST }, { type: "text", text: SECOND }],
              usage: { input_tokens: 1, output_tokens: 1 },
              stop_reason: "end_turn",
            }),
          },
        } as unknown as Anthropic,
      },
    },
    {
      name: "Anthropic, a thinking block between the two",
      first: FIRST,
      options: {
        model: "anthropic/claude-haiku-4-5-20251001",
        anthropicClient: {
          messages: {
            create: async () => ({
              model: "claude-haiku-4-5-20251001",
              content: [{ type: "text", text: FIRST }, { type: "thinking", thinking: "NOT-AN-ANSWER" }, { type: "text", text: SECOND }],
              usage: { input_tokens: 1, output_tokens: 1 },
              stop_reason: "end_turn",
            }),
          },
        } as unknown as Anthropic,
      },
    },
    {
      name: "Google, a second candidate",
      first: FIRST,
      options: {
        model: "google/gemini-2.5-flash",
        googleClient: {
          models: {
            generateContent: async () => ({
              // What the SDK's `text` gives: the first candidate only.
              text: FIRST,
              candidates: [
                { index: 0, finishReason: "STOP", content: { parts: [{ text: "NOT-AN-ANSWER", thought: true }, { text: FIRST }] } },
                { index: 1, finishReason: "STOP", content: { parts: [{ text: SECOND }] } },
              ],
            }),
          },
        } as unknown as GoogleGenAI,
      },
    },
    {
      name: "OpenRouter, a second choice",
      first: FIRST,
      options: {
        model: "openrouter/openai/gpt-4o",
        openRouterClient: {
          chat: { completions: { create: async () => ({ model: "m", choices: [{ message: { content: FIRST }, finish_reason: "stop" }, { message: { content: SECOND }, finish_reason: "stop" }] }) } },
        } as unknown as OpenAI,
      },
    },
    {
      name: "OpenAI, content as a list of parts",
      first: null,
      options: {
        model: "openai/gpt-4o",
        openaiClient: {
          chat: {
            completions: {
              create: async () => ({ model: "m", choices: [{ message: { content: [{ type: "text", text: FIRST }, { type: "refusal", refusal: "NOT-AN-ANSWER" }, { type: "text", text: SECOND }] }, finish_reason: "stop" }] }),
            },
          },
        } as unknown as OpenAI,
      },
    },
    {
      name: "DeepSeek, a list of parts in a second choice",
      first: FIRST,
      options: {
        model: "deepseek/deepseek-v4-pro",
        deepseekClient: {
          chat: {
            completions: {
              create: async () => ({ model: "m", choices: [{ message: { content: FIRST }, finish_reason: "stop" }, { message: { content: [{ type: "text", text: SECOND }] }, finish_reason: "stop" }] }),
            },
          },
        } as unknown as OpenAI,
      },
    },
  ];

  for (const { name, options, first } of providers) {
    it(`gives every block of text the model returned, in order: ${name}`, async () => {
      const response = await quietly(() => chat(...ASK, { ...options, allTextBlocks: true }));
      assert.equal(response.content, FIRST + SECOND);
      // Read on its own the first block is a clean verdict; the whole answer is not one the strict parser takes.
      assert.ok(parseVerify(FIRST, ["cv.summary"]).ok);
      assert.ok(!parseVerify(response.content, ["cv.summary"]).ok);
    });

    it(`keeps today's answer for a caller that does not set it: ${name}`, async () => {
      if (first === null) {
        await assert.rejects(quietly(() => chat(...ASK, options)), /No response from OpenAI/);
        return;
      }
      assert.equal((await quietly(() => chat(...ASK, options))).content, first);
    });
  }

  it("reports the ending of a later choice that was cut off, since its text is used too", async () => {
    const choices = [{ message: { content: "" }, finish_reason: "stop" }, { message: { content: FIRST }, finish_reason: "length" }];
    const openaiClient = { chat: { completions: { create: async () => ({ model: "m", choices }) } } } as unknown as OpenAI;
    const response = await quietly(() => chat(...ASK, { model: "openai/gpt-4o", openaiClient, allTextBlocks: true }));
    assert.equal(response.finishReason, "length");
    for (const { name, options } of providers) {
      const normal = (await quietly(() => chat(...ASK, { ...options, allTextBlocks: true }))).finishReason;
      assert.ok(normal === null || ["stop", "STOP", "end_turn"].includes(normal), name);
    }
  });

  it("gives a one-block answer unchanged, and still fails when no block holds text", async () => {
    const one = providers[3].options;
    const single: ChatOptions = {
      ...one,
      openRouterClient: { chat: { completions: { create: async () => ({ model: "m", choices: [{ message: { content: FIRST }, finish_reason: "stop" }] }) } } } as unknown as OpenAI,
    };
    assert.equal((await quietly(() => chat(...ASK, { ...single, allTextBlocks: true }))).content, FIRST);
    const empties: ChatOptions[] = [
      { ...one, openRouterClient: { chat: { completions: { create: async () => ({ model: "m", choices: [{ message: { content: [] }, finish_reason: "stop" }] }) } } } as unknown as OpenAI },
      { ...one, openRouterClient: { chat: { completions: { create: async () => ({ model: "m", choices: [{ message: { content: [{ type: "refusal", refusal: "no" }] } }] }) } } } as unknown as OpenAI },
      { ...one, openRouterClient: { chat: { completions: { create: async () => ({ model: "m", choices: [] }) } } } as unknown as OpenAI },
      {
        model: "anthropic/claude-haiku-4-5-20251001",
        anthropicClient: { messages: { create: async () => ({ content: [{ type: "thinking", thinking: "x" }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: "end_turn" }) } } as unknown as Anthropic,
      },
      {
        model: "google/gemini-2.5-flash",
        googleClient: { models: { generateContent: async () => ({ text: undefined, candidates: [{ content: { parts: [{ text: "x", thought: true }] } }] }) } } as unknown as GoogleGenAI,
      },
    ];
    for (const [position, options] of empties.entries()) {
      await assert.rejects(quietly(() => chat(...ASK, { ...options, allTextBlocks: true })), Error, `empty answer ${position}`);
    }
  });
});
