import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  buildChatSystemPrompt,
  isAIQuery,
  isProfessionalExperienceQuery,
  isSkillQuery,
} from "../app/api/lib/prompts";

describe("prompt query classifiers", () => {
  it("detects professional experience wording", () => {
    assert.equal(isProfessionalExperienceQuery("Tell me about your professional experience"), true);
    assert.equal(isProfessionalExperienceQuery("What hobbies do you have?"), false);
  });

  it("detects skill and technology questions", () => {
    assert.equal(isSkillQuery("Do you have experience with TypeScript?"), true);
    assert.equal(isSkillQuery("When can you start?"), false);
  });

  it("detects AI-related keywords", () => {
    assert.equal(isAIQuery("Have you built agentic LLM systems?"), true);
    assert.equal(isAIQuery("Describe your Kubernetes work"), false);
  });
});

describe("buildChatSystemPrompt", () => {
  const savedPublic = process.env.LANGFUSE_PUBLIC_KEY;
  const savedCalendly = process.env.NEXT_PUBLIC_CALENDLY_LINK;

  afterEach(() => {
    if (savedPublic === undefined) delete process.env.LANGFUSE_PUBLIC_KEY;
    else process.env.LANGFUSE_PUBLIC_KEY = savedPublic;
    if (savedCalendly === undefined) delete process.env.NEXT_PUBLIC_CALENDLY_LINK;
    else process.env.NEXT_PUBLIC_CALENDLY_LINK = savedCalendly;
  });

  it("injects KB context and calendly via legacy placeholders when Langfuse is unset", async () => {
    delete process.env.LANGFUSE_PUBLIC_KEY;
    delete process.env.NEXT_PUBLIC_CALENDLY_LINK;

    const context = "KB_BLOCK_FOR_TEST";
    const calendly = "https://calendly.test/book";
    const prompt = await buildChatSystemPrompt(context, { calendlyLink: calendly });

    assert.match(prompt, new RegExp(context));
    assert.match(prompt, /https:\/\/calendly\.test\/book/);
    assert.equal(prompt.includes("{CALENDLY_LINK}"), false);
    // Legacy replace uses a single String.replace — later {CONTEXT} tokens may remain.
    assert.equal(prompt.includes("{CONTEXT}"), true);
  });
});