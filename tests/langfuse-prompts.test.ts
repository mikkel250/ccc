import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { compilePrompt, getPrompt } from "../app/api/lib/langfuse-prompts";
import { CHAT_SYSTEM_PROMPT } from "../app/api/lib/chat-prompt";

const LANGFUSE_KEYS = ["LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY", "LANGFUSE_BASE_URL"] as const;

describe("langfuse-prompts (local fallback)", () => {
  const saved: Partial<Record<(typeof LANGFUSE_KEYS)[number], string | undefined>> = {};

  afterEach(() => {
    for (const key of LANGFUSE_KEYS) {
      const previous = saved[key];
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });

  it("uses hardcoded chat prompt when Langfuse keys are unset", async () => {
    for (const key of LANGFUSE_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }

    const prompt = await getPrompt("portfolio-chat-system");
    assert.equal(prompt.__langfusePrompt, null);
    const compiled = prompt.compile({ context: "CTX", calendly_link: "https://cal.example" });
    assert.equal(compiled, CHAT_SYSTEM_PROMPT);
  });

  it("compilePrompt returns the portfolio chat template without Langfuse", async () => {
    for (const key of LANGFUSE_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }

    const compiled = await compilePrompt("portfolio-chat-system", {
      context: "ignored-by-legacy-template",
      calendly_link: "",
    });
    assert.match(compiled, /recruiting assistant/i);
    assert.match(compiled, /\{CONTEXT\}/);
  });
});