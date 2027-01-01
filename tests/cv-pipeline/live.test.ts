import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { CliProviderError, type CliErrorKind } from "../../app/api/lib/cli-provider";
import { classifyChatError, createLivePipelineDeps, createStepChat, layoutWith } from "../../app/api/lib/cv-pipeline/live";
import type { CvPipelineDeps } from "../../app/api/lib/cv-pipeline/pipeline";
import type { FailureKind } from "../../app/api/lib/cv-pipeline/step-runner";
import type { CvPipelineInput, Draft, PdfInspection, Plan, RoleKind } from "../../app/api/lib/cv-pipeline/types";
import { cleanFixtureDraft, fixturePlan, FIXTURE_JOB } from "../helpers/cv-fixture-draft";
import { RateLimitError } from "../../app/api/lib/errors";
import type { ChatOptions, ChatResponse } from "../../app/api/lib/llm";

describe("classifyChatError", () => {
  it("maps each kind of CLI failure: a tool that cannot run is skipped, not retried", () => {
    const expected: Record<CliErrorKind, FailureKind> = {
      usage_limit: "usage_limit",
      timeout: "timeout",
      auth: "unavailable",
      not_installed: "unavailable",
      blocked: "unavailable",
      config: "unavailable",
      bad_output: "error",
      failed: "error",
    };
    for (const [kind, want] of Object.entries(expected)) {
      assert.equal(classifyChatError(new CliProviderError(kind as CliErrorKind, "x")), want, kind);
    }
  });

  it("treats a cancelled call as aborted, whatever else the error says", () => {
    assert.equal(classifyChatError(new DOMException("The operation was aborted", "AbortError")), "aborted");
    const named = new Error("429 rate limit exceeded");
    named.name = "AbortError";
    assert.equal(classifyChatError(named), "aborted");
  });

  it("reads usage limits and timeouts from API errors", () => {
    assert.equal(classifyChatError(new RateLimitError("slow down")), "usage_limit");
    assert.equal(classifyChatError(new Error("429 Too Many Requests")), "usage_limit");
    assert.equal(classifyChatError(new Error("Rate limit exceeded for model")), "usage_limit");
    assert.equal(classifyChatError(new Error("You exceeded your current quota")), "usage_limit");
    assert.equal(classifyChatError(new Error("RESOURCE_EXHAUSTED")), "usage_limit");
    assert.equal(classifyChatError(Object.assign(new Error("nope"), { status: 429 })), "usage_limit");
    assert.equal(classifyChatError(new Error("LLM request timed out after 300000ms")), "timeout");
    assert.equal(classifyChatError(new Error("ETIMEDOUT")), "timeout");
  });

  it("treats a missing key or a refused login as unavailable", () => {
    assert.equal(classifyChatError(new Error("OPENROUTER_API_KEY is not set")), "unavailable");
    assert.equal(classifyChatError(Object.assign(new Error("Unauthorized"), { status: 401 })), "unavailable");
    assert.equal(classifyChatError(Object.assign(new Error("Forbidden"), { status: 403 })), "unavailable");
    assert.equal(classifyChatError(Object.assign(new Error("Insufficient credits"), { status: 402 })), "unavailable");
  });

  it("calls anything else an error", () => {
    assert.equal(classifyChatError(new Error("No response from openrouter")), "error");
    assert.equal(classifyChatError("a string"), "error");
    assert.equal(classifyChatError(undefined), "error");
    assert.equal(classifyChatError(Object.assign(new Error("server"), { status: 500 })), "error");
  });
});

describe("createStepChat", () => {
  it("sends the prompt through chat() with the step's settings and returns the answer with its usage", async () => {
    const calls: { messages: unknown; system: string; options: ChatOptions }[] = [];
    const response: ChatResponse = {
      content: "ANSWER",
      usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18, cachedPromptTokens: 5 },
      model: "x/y",
      finishReason: "stop",
      costUsd: 0.25,
    };
    const stepChat = createStepChat(async (messages, system, options) => {
      calls.push({ messages, system, options: options ?? {} });
      return response;
    });
    const signal = new AbortController().signal;
    const result = await stepChat(
      { system: "SYSTEM", user: "USER" },
      { model: "cli/claude/opus", effort: "low", maxTokens: 123, temperature: 0.3, signal, source: "cv-pipeline:plan" }
    );
    assert.deepEqual(result, {
      content: "ANSWER",
      usage: { promptTokens: 11, completionTokens: 7, cachedPromptTokens: 5 },
      finishReason: "stop",
      costUsd: 0.25,
    });
    assert.deepEqual(calls, [
      {
        messages: [{ role: "user", content: "USER" }],
        system: "SYSTEM",
        options: { model: "cli/claude/opus", reasoningEffort: "low", maxTokens: 123, temperature: 0.3, signal, source: "cv-pipeline:plan", redactFailureText: true, allTextBlocks: true },
      },
    ]);
  });

  it("leaves out what the provider did not report or the step did not set", async () => {
    let seen: ChatOptions = {};
    const stepChat = createStepChat(async (_messages, _system, options) => {
      seen = options ?? {};
      return { content: "A", usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 }, model: "m", finishReason: null };
    });
    const result = await stepChat({ system: "S", user: "U" }, { model: "a/b", maxTokens: 1, temperature: 0, source: "s" });
    assert.deepEqual(result, { content: "A", usage: { promptTokens: 1, completionTokens: 2 }, finishReason: null });
    assert.ok(!("reasoningEffort" in seen) && !("signal" in seen));
    assert.equal(seen.redactFailureText, true, "every pipeline call keeps provider error text out of logs and traces");
    assert.equal(seen.allTextBlocks, true, "every pipeline call gets all the text the model returned, so the strict parsers see it all");
  });
});

describe("createStepChat: counts a provider reported", () => {
  it("passes on numbers only, so no text a provider sent reaches a total that is printed", async () => {
    const reply = {
      content: "A",
      usage: { promptTokens: "INVENTED-CLIENT", completionTokens: Number.NaN, totalTokens: 1, cachedPromptTokens: "INVENTED-CLIENT" },
      model: "m",
      finishReason: null,
      costUsd: "INVENTED-CLIENT",
    } as unknown as ChatResponse;
    const result = await createStepChat(async () => reply)({ system: "S", user: "U" }, { model: "a/b", maxTokens: 1, temperature: 0, source: "s" });
    assert.deepEqual(result, { content: "A", usage: { promptTokens: 0, completionTokens: 0 }, finishReason: null });
  });
});

describe("createStepChat: how the answer ended", () => {
  async function endingFor(finishReason: string | null): Promise<string | null> {
    const stepChat = createStepChat(async () => ({ content: "A", usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 }, model: "m", finishReason }));
    const result = await stepChat({ system: "S", user: "U" }, { model: "a/b", maxTokens: 1, temperature: 0, source: "s" });
    return result.finishReason;
  }

  it("puts every provider's word for the same ending into one vocabulary", async () => {
    const cases: [string | null, string | null][] = [
      ["stop", "stop"],
      ["end_turn", "stop"],
      ["stop_sequence", "stop"],
      ["STOP", "stop"],
      ["length", "length"],
      ["max_tokens", "length"],
      ["MAX_TOKENS", "length"],
      ["model_context_window_exceeded", "length"],
      ["refusal", "refusal"],
      ["content_filter", "content_filter"],
      ["SAFETY", "content_filter"],
      ["RECITATION", "content_filter"],
      ["PROHIBITED_CONTENT", "content_filter"],
      [null, null],
    ];
    for (const [raw, want] of cases) assert.equal(await endingFor(raw), want, String(raw));
  });

  it("calls an ending it does not know 'other', never a normal stop", async () => {
    for (const raw of ["tool_use", "pause_turn", "MALFORMED_FUNCTION_CALL", "error", "", "something new"]) {
      assert.equal(await endingFor(raw), "other", raw);
    }
  });
});

describe("layoutWith", () => {
  const inspection: PdfInspection = { pages: 2, orphans: [], lastPageLines: 9 };
  const pdf = Buffer.from("PDF");

  it("renders the Word file, then inspects the PDF", async () => {
    const seen: Buffer[] = [];
    const layout = layoutWith(
      async (docx) => {
        seen.push(docx);
        return { ok: true, pdf };
      },
      async (rendered) => {
        seen.push(rendered);
        return { ok: true, data: inspection };
      }
    );
    const docx = Buffer.from("DOCX");
    assert.deepEqual(await layout(docx), { ok: true, pdf, inspection });
    assert.deepEqual(seen, [docx, pdf]);
  });

  it("passes on a failure to render or to inspect", async () => {
    const failed = layoutWith(
      async () => ({ ok: false, error: "PDF renderer is not available" }),
      async () => assert.fail("must not inspect")
    );
    assert.deepEqual(await failed(Buffer.from("x")), { ok: false, error: "PDF renderer is not available" });
    const unread = layoutWith(
      async () => ({ ok: true, pdf }),
      async () => ({ ok: false, error: "PDF inspection failed" })
    );
    assert.deepEqual(await unread(Buffer.from("x")), { ok: false, error: "PDF inspection failed" });
  });
});

describe("createLivePipelineDeps: the code check it wires", () => {
  let deps: CvPipelineDeps;
  let plan: Plan;
  let kind: RoleKind;
  const input: CvPipelineInput = { jobDescription: FIXTURE_JOB, wantLetter: true, wantReply: true, wantPdf: false };

  before(async () => {
    deps = await createLivePipelineDeps({
      packDir: "tests/fixtures/cv-pack",
      roleKindsDir: "config/cv/role-kinds",
      checkConfigDir: "config/cv",
      chat: async () => {
        throw new Error("no model is called in these tests");
      },
    });
    plan = fixturePlan(deps.pack);
    const found = deps.roleKinds.find((roleKind) => roleKind.id === "software-engineering");
    assert.ok(found);
    kind = found;
  });

  /** What the wired check reports, as `code@where`, each once. */
  function found(draft: Draft, request: Partial<CvPipelineInput> = {}, planned: Partial<Plan> = {}, roleKind: RoleKind = kind): string[] {
    return [...new Set(deps.check(draft, { ...plan, ...planned }, roleKind, { ...input, ...request }).map((issue) => `${issue.code}@${issue.where}`))].sort();
  }

  function withLetterLine(text: string): Draft {
    const draft = cleanFixtureDraft();
    draft.letter!.paragraphs[1] = { text, factIds: ["e1.b0"] };
    return draft;
  }

  it("runs the real check on the loaded pack: a clean draft passes and an invented number does not", () => {
    assert.deepEqual(found(cleanFixtureDraft()), []);
    const draft = cleanFixtureDraft();
    draft.cv.roles[1].bullets![0] = { text: "Led 999 engineers on a booking service for 85 clinics.", factIds: ["e1.b0"] };
    assert.deepEqual(found(draft), ["number_untraced@cv.e1.b0"]);
  });

  it("gives the check the job description of the request", () => {
    // The clean letter tells the company about its 500 depots: only the posting has that number.
    assert.deepEqual(found(cleanFixtureDraft(), { jobDescription: "Fernhollow Freight is hiring a Product Engineer." }), ["number_untraced@letter.p1"]);
  });

  it("gives the check the research of the request", () => {
    const draft = withLetterLine("You opened 77 sites.");
    assert.deepEqual(found(draft, { research: "Fernhollow opened 77 sites." }), []);
    assert.deepEqual(found(draft), ["number_untraced@letter.p1"]);
  });

  it("gives the check the company and the role of the request", () => {
    const draft = cleanFixtureDraft();
    draft.letter!.greeting = "Dear Zephyrine Labs team,";
    draft.letter!.paragraphs[0] = { text: "I am applying for the Depot Systems Lead role at Zephyrine Labs.", factIds: [] };
    const planned = { company: "Zephyrine Labs", jobTitle: "Depot Systems Lead" };
    assert.deepEqual(found(draft, { company: "Zephyrine Labs", role: "Depot Systems Lead" }, planned), []);
    assert.notDeepEqual(found(draft, { role: "Depot Systems Lead" }, planned), [], "without the company");
    assert.notDeepEqual(found(draft, { company: "Zephyrine Labs" }, planned), [], "without the role");
  });

  it("reads a shortened line with the loaded check config: a dropped hedge is seen", () => {
    assert.ok(deps.keepsNumbersAndQualifiers("Cut export time from about 40 minutes to 6 for the team", "Cut export time from about 40 minutes to 6"));
    assert.ok(!deps.keepsNumbersAndQualifiers("Cut export time from about 40 minutes to 6", "Cut export time from 40 minutes to 6"));
  });

  it("gives the check the role kind, so it judges what that kind prints", () => {
    const draft = cleanFixtureDraft();
    draft.cv.roles = draft.cv.roles.filter((role) => role.roleId !== "e2");
    assert.deepEqual(found(draft), ["structure@cv.e2"]);
    const noExperience: RoleKind = { ...kind, omitSections: [...kind.omitSections, "experience"] };
    assert.ok(!found(draft, {}, {}, noExperience).includes("structure@cv.e2"));
  });
});
