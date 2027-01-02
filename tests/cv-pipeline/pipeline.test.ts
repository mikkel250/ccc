import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkDraft } from "../../app/api/lib/cv-pipeline/check";
import {
  getPipelineConfig,
  runCvPipeline,
  type BuiltDocuments,
  type CvPipelineDeps,
  type LayoutResult,
  type PipelineConfig,
} from "../../app/api/lib/cv-pipeline/pipeline";
import { join } from "node:path";
import { mayShorten } from "../../app/api/lib/cv-pipeline/check";
import { loadCheckConfig } from "../../app/api/lib/cv-pipeline/check-config";
import { getParseLimits, parseDraft } from "../../app/api/lib/cv-pipeline/parse";
import { listDraftLines, type StepPrompt } from "../../app/api/lib/cv-pipeline/prompts";
import type { StepFailureReason, StepRequest, StepResult } from "../../app/api/lib/cv-pipeline/step-runner";
import type {
  CvPipelineInput,
  CvPipelineSuccess,
  Draft,
  Fact,
  Issue,
  Pack,
  PipelineStepName,
  Plan,
  RoleKind,
} from "../../app/api/lib/cv-pipeline/types";

// ---------------------------------------------------------------------------
// Invented pack
// ---------------------------------------------------------------------------

function fact(id: string, scope: string, text: string): Fact {
  return { id, scope, text, kind: "bullet" };
}

const FACTS: Fact[] = [
  fact("e0.b0", "role:e0", "Cut invoice export time from about 40 minutes to 6."),
  fact("e0.b1", "role:e0", "Ran the weekly on-call handover for a team of 5."),
  fact("e1.b0", "role:e1", "Answered around 30 customer tickets a day."),
];

const PACK: Pack = {
  name: "Wren Okafor",
  contact: { location: "Lisbon", phone: "555 0100", email: "wren@example.com", links: [] },
  roles: [
    { id: "e0", title: "Software Engineer, Crumbline", dates: "2021 - Present", years: "2021 – Present", factIds: ["e0.b0", "e0.b1"], subroles: [] },
    { id: "e1", title: "Support Agent, Pennywhistle", dates: "2018 - 2021", years: "2018 – 2021", factIds: ["e1.b0"], subroles: [] },
  ],
  sideProjects: [],
  skills: [{ id: "sk0", category: "Languages", items: ["TypeScript"] }],
  education: [{ id: "ed0", text: "BSc Geography, Harrowgate College" }],
  certifications: [],
  facts: Object.fromEntries(FACTS.map((entry) => [entry.id, entry])),
  guides: { voice: "Short sentences.", story: "A builder who talks to customers.", avoid: [], privateNames: [] },
  banned: [],
  examples: [
    { name: "alder", cvText: "ALDER-CV-MARKER", letterText: "ALDER-LETTER", jdText: "Alder posting" },
    { name: "birch", cvText: "BIRCH-CV-MARKER", letterText: "BIRCH-LETTER", jdText: "Birch posting" },
  ],
};

const KIND: RoleKind = {
  id: "software-engineering",
  label: "Software engineering",
  describes: "Builds software.",
  lead: "Recent engineering work.",
  condense: "Support roles shrink.",
  omitSections: [],
  sectionOrder: ["summary", "experience", "skills", "education"],
  maxCvPages: 2,
  targetCvWords: 900,
  targetLetterWords: 350,
};

const HOURLY: RoleKind = { ...KIND, id: "field-hourly", label: "Hourly work", maxCvPages: 1 };

// ---------------------------------------------------------------------------
// Model answers
// ---------------------------------------------------------------------------

function planJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    roleKind: "software-engineering",
    company: "Fernhollow Freight",
    jobTitle: "Product Engineer",
    headline: "Product Engineer",
    needs: [{ need: "faster exports", factIds: ["e0.b0"] }],
    leadWith: "Exports.",
    roles: [
      { roleId: "e0", treatment: "full" },
      { roleId: "e1", treatment: "condensed" },
    ],
    sideProjectIds: [],
    factIds: ["e0.b0", "e0.b1", "e1.b0"],
    leaveOut: [],
    gaps: ["no Terraform"],
    jdAsksForAiCoding: false,
    example: { name: "alder", close: true },
    letterAngle: "The export story.",
    ...overrides,
  });
}

type Bullet = [text: string, priority?: number];

interface DraftSpec {
  e0?: Bullet[];
  e1?: Bullet[];
  summary?: string;
  letter?: string[] | null;
  reply?: string;
}

function bullets(roleId: string, list: Bullet[]) {
  return list.map(([text, priority]) => ({ text, factIds: [`${roleId}.b0`], ...(priority ? { priority } : {}) }));
}

function draftJson(spec: DraftSpec = {}): string {
  const letter = spec.letter === undefined ? ["Opening paragraph.", "Closing paragraph."] : spec.letter;
  return JSON.stringify({
    cv: {
      headline: "Product Engineer",
      summary: { text: spec.summary ?? "I build tools for small teams.", factIds: ["e0.b0"] },
      roles: [
        { roleId: "e0", bullets: bullets("e0", spec.e0 ?? [["E0-A", 5], ["E0-B", 3]]) },
        { roleId: "e1", bullets: bullets("e1", spec.e1 ?? [["E1-A", 2]]) },
      ],
      sideProjects: [],
      skills: [{ category: "Languages", items: ["TypeScript"] }],
      educationIds: ["ed0"],
      certificationIds: [],
    },
    ...(letter ? { letter: { greeting: "Dear team,", paragraphs: letter.map((text) => ({ text, factIds: ["e0.b0"] })), closing: "Regards," } } : {}),
    ...(spec.reply ? { reply: { text: spec.reply, factIds: [] } } : {}),
  });
}

/** A written draft with its roles changed, as the writer might return them. */
function withRoles(json: string, change: (roles: { roleId: string; bullets: unknown[] }[]) => void): string {
  const draft = JSON.parse(json);
  change(draft.cv.roles);
  return JSON.stringify(draft);
}

function reviewJson(problems: Record<string, string>[] = []): string {
  return JSON.stringify({ problems });
}

/**
 * A verdict for every labelled line in a verify prompt. The lines named in
 * `unsupported` fail, whatever they say; so does a line whose text holds one
 * of the `unsupportedText` markers, until a repair takes the marker out.
 */
function verifyJson(prompt: StepPrompt, unsupported: Record<string, string> = {}, unsupportedText: Record<string, string> = {}): string {
  const lines = [...prompt.user.matchAll(/^((?:cv|letter|reply)[\w.]*): (.*)$/gm)].map((match) => ({ where: match[1], text: match[2] }));
  return JSON.stringify({
    lines: lines.map(({ where, text }) => {
      const marker = Object.keys(unsupportedText).find((candidate) => text.includes(candidate));
      const reason = where in unsupported ? unsupported[where] : marker === undefined ? undefined : unsupportedText[marker];
      return reason === undefined ? { where, supported: true } : { where, supported: false, quote: "QUOTE", reason };
    }),
  });
}

/** The labels a verify prompt asks about. */
function askedLabels(prompt: StepPrompt): string[] {
  return [...prompt.user.matchAll(/^((?:cv|letter|reply)[\w.]*): /gm)].map((match) => match[1]);
}

function repairJson(lines: { where: string; text: string; factIds?: string[] }[]): string {
  return JSON.stringify({ lines: lines.map((line) => ({ factIds: ["e0.b0"], ...line })) });
}

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

type Scripted = string | { fail: StepFailureReason };
/** `verify` left out: every line is judged supported. `unsupported`: the verifier fails those lines. */
type Script = Partial<Record<PipelineStepName, Scripted[]>> & { unsupported?: Record<string, string>; unsupportedText?: Record<string, string> };

const CONFIG: PipelineConfig = {
  steps: {
    plan: { models: ["x/planner"], maxTokens: 100, temperature: 0 },
    write: { models: ["x/writer"], effort: "low", maxTokens: 100, temperature: 0 },
    review: { models: ["y/reviewer"], maxTokens: 100, temperature: 0 },
    revise: { models: ["x/reviser"], maxTokens: 100, temperature: 0 },
    verify: { models: ["z/verifier"], maxTokens: 100, temperature: 0 },
    repair: { models: ["x/repairer"], maxTokens: 100, temperature: 0 },
  },
  // Off here, so the tests of the other steps say what those steps do. `REPAIR_ON` turns it on.
  repair: { maxLines: 0, minOrphans: 0 },
  // Off here too: the drafts in this file are a few words long. `THIN_ON` turns the warning on.
  minCvWordsPercent: 0,
  // And here: the plans in this file are small on purpose.
  minPlanWordsPercent: 0,
  maxTrims: 8,
  trimBatch: 3,
  trimLinesPerBullet: 2,
  requireLayout: true,
  craftExample: "birch",
  blockingReviewKinds: ["overclaim", "avoid_list", "mismatch"],
  maxLetterPages: 1,
  letterForms: { closings: ["Sincerely,", "Regards,"], openings: ["Dear"], addressees: ["Hiring Team", "Team"], titles: [], maxNameWords: 4 },
};

function bulletTexts(draft: Draft): string[] {
  return draft.cv.roles.flatMap((role) => (role.bullets ?? []).map((bullet) => bullet.text));
}

function letterWords(draft: Draft): number {
  const text = (draft.letter?.paragraphs ?? []).map((paragraph) => paragraph.text).join(" ").trim();
  return text === "" ? 0 : text.split(/\s+/).length;
}

/** Flags lines by marker so each test decides what the code check finds. */
function markerCheck(draft: Draft): Issue[] {
  const issues: Issue[] = [];
  for (const line of listDraftLines(draft, PACK)) {
    if (line.text.includes("ZERO-DOWNTIME")) issues.push({ code: "absolute_unsupported", severity: "error", where: line.where, message: "unsupported absolute" });
    if (line.text.includes("INVENTED-42")) issues.push({ code: "number_untraced", severity: "error", where: line.where, message: "untraced number" });
    if (line.text.includes("WARNME")) issues.push({ code: "first_person_in_bullet", severity: "warn", where: line.where, message: "first person" });
  }
  return issues;
}

interface HarnessOptions {
  config?: Partial<PipelineConfig>;
  check?: (draft: Draft) => Issue[];
  /** CV bullets that fit on one page. */
  bulletsPerPage?: number;
  /** Letter words that fit on one page. */
  letterWordsPerPage?: number;
  layoutFails?: boolean;
  orphan?: boolean;
  /** Every CV bullet and letter paragraph ending in this word prints with it alone on its last line. */
  orphanWord?: string;
  buildThrows?: boolean;
  roleKinds?: RoleKind[];
  pack?: Pack;
  skillEvidence?: CvPipelineDeps["skillEvidence"];
  mayShorten?: CvPipelineDeps["mayShorten"];
}

function harness(script: Script, options: HarnessOptions = {}) {
  const requests: { step: PipelineStepName; models: string[]; effort?: string; prompt: StepPrompt }[] = [];
  const layouts: string[] = [];
  const perPage = options.bulletsPerPage ?? 4;
  const lettersPerPage = options.letterWordsPerPage ?? 50;
  let clock = 0;
  let markers = 0;
  let lastBuilt: Draft | undefined;

  const runStep = async <T>(request: StepRequest<T>): Promise<StepResult<T>> => {
    requests.push({ step: request.step, models: request.models, effort: request.effort, prompt: request.prompt });
    const scripted = script[request.step];
    const next = request.step === "verify" && scripted === undefined ? verifyJson(request.prompt, script.unsupported, script.unsupportedText) : scripted?.shift();
    if (next === undefined) throw new Error(`unexpected ${request.step} call`);
    clock += 10;
    const row = { step: request.step, model: request.models[0], attempt: 1, ms: 10, promptTokens: 100, completionTokens: 20, estCostUsd: 0.01 };
    if (typeof next !== "string") return { ok: false, reason: next.fail, telemetry: [{ ...row, outcome: "error" }] };
    const parsed = request.parse(next);
    if (!parsed.ok) return { ok: false, reason: "bad_output", telemetry: [{ ...row, outcome: "bad_output" }] };
    return { ok: true, data: parsed.data, model: request.models[0], telemetry: [{ ...row, outcome: "ok" }] };
  };

  const build = async (draft: Draft): Promise<BuiltDocuments> => {
    if (options.buildThrows) throw new Error("Could not build .docx: unprintable text at summary");
    lastBuilt = draft;
    return {
      cvDocx: Buffer.from(`cv:${bulletTexts(draft).length}`),
      ...(draft.letter ? { letterDocx: Buffer.from(`letter:${letterWords(draft)}`), letterText: draft.letter.paragraphs.map((p) => p.text).join("\n\n") } : {}),
      curatedJson: { bullets: bulletTexts(draft) },
    };
  };

  const layout = async (docx: Buffer): Promise<LayoutResult> => {
    const [kind, raw] = docx.toString().split(":");
    layouts.push(docx.toString());
    if (options.layoutFails) return { ok: false, error: "PDF rendering failed" };
    const count = Number(raw);
    const pages = kind === "cv" ? Math.max(1, Math.ceil(count / perPage)) : count > lettersPerPage ? 2 : 1;
    const lastPageLines = kind === "cv" ? (((count - 1) % perPage) + 1) * 2 : 10;
    const word = options.orphanWord;
    const paragraphs = lastBuilt === undefined ? [] : kind === "cv" ? bulletTexts(lastBuilt) : (lastBuilt.letter?.paragraphs ?? []).map((paragraph) => paragraph.text);
    const ragged = word === undefined ? [] : paragraphs.filter((text) => text.endsWith(` ${word}`)).map((paragraph) => ({ page: 1, text: word, paragraph }));
    return {
      ok: true,
      pdf: Buffer.from(`pdf-of-${docx.toString()}`),
      inspection: { pages, lastPageLines, orphans: options.orphan ? [{ page: 1, text: "teams.", paragraph: "UNMATCHED teams." }] : ragged },
    };
  };

  const deps: CvPipelineDeps = {
    pack: options.pack ?? PACK,
    roleKinds: options.roleKinds ?? [KIND, HOURLY],
    config: { ...CONFIG, ...options.config },
    runStep,
    check: (draft) => (options.check ?? markerCheck)(draft),
    skillEvidence: options.skillEvidence ?? (() => []),
    mayShorten: options.mayShorten ?? (() => true),
    build,
    layout,
    nonce: () => `n7q${(markers += 1)}`,
    now: () => clock,
  };
  return { deps, requests, layouts, script };
}

const INPUT: CvPipelineInput = {
  jobDescription: "JD-MARKER We need a product engineer.",
  company: "Fernhollow Freight",
  role: "Product Engineer",
  wantLetter: true,
  wantReply: false,
  wantPdf: false,
};

function succeeded(result: Awaited<ReturnType<typeof runCvPipeline>>): CvPipelineSuccess {
  assert.ok(result.ok, result.ok ? "" : result.error);
  return result;
}

function codes(result: CvPipelineSuccess, severity: Issue["severity"] = "error"): string[] {
  return result.issues.filter((issue) => issue.severity === severity).map((issue) => `${issue.code}@${issue.where}`);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("runCvPipeline: clean run", () => {
  it("plans, writes, reviews and renders, and skips the revision when nothing was found", async () => {
    const { deps, requests } = harness({ plan: [planJson()], write: [draftJson()], review: [reviewJson()] });
    const result = succeeded(await runCvPipeline(deps, INPUT));

    assert.equal(result.status, "ready");
    assert.deepEqual(result.issues, []);
    assert.deepEqual(requests.map((request) => request.step), ["plan", "write", "review", "verify"]);
    assert.deepEqual(requests.map((request) => request.models[0]), ["x/planner", "x/writer", "y/reviewer", "z/verifier"]);
    assert.equal(requests[1].effort, "low");
    assert.equal(result.roleKind, "software-engineering");
    assert.equal(result.exampleUsed, "alder");
    assert.deepEqual(result.gaps, ["no Terraform"]);
    assert.equal(result.cv.docxBase64, Buffer.from("cv:3").toString("base64"));
    assert.equal(result.cv.pages, 1);
    assert.equal(result.cv.pdfBase64, undefined, "no PDF unless asked");
    assert.equal(result.letter?.pages, 1);
    assert.equal(result.letterText, "Opening paragraph.\n\nClosing paragraph.");
    assert.deepEqual(result.curatedJson, { bullets: ["E0-A", "E0-B", "E1-A"] });
    assert.equal(result.steps.length, 4);
    assert.deepEqual(result.totals, { ms: 40, promptTokens: 400, completionTokens: 80, estCostUsd: 0.04 });
  });

  it("returns PDFs when asked, and the reply when asked", async () => {
    const { deps } = harness({ plan: [planJson()], write: [draftJson({ reply: "Thanks for writing." })], review: [reviewJson()] });
    const result = succeeded(await runCvPipeline(deps, { ...INPUT, wantPdf: true, wantReply: true }));
    assert.equal(result.cv.pdfBase64, Buffer.from("pdf-of-cv:3").toString("base64"));
    assert.equal(result.letter?.pdfBase64, Buffer.from("pdf-of-letter:4").toString("base64"));
    assert.equal(result.replyText, "Thanks for writing.");
  });

  it("writes no letter when none is wanted", async () => {
    const { deps, layouts } = harness({ plan: [planJson()], write: [draftJson({ letter: null })], review: [reviewJson()] });
    const result = succeeded(await runCvPipeline(deps, { ...INPUT, wantLetter: false }));
    assert.equal(result.letter, undefined);
    assert.equal(result.letterText, undefined);
    assert.deepEqual(layouts, ["cv:3"]);
  });
});

describe("runCvPipeline: examples", () => {
  it("gives the writer the planner's example and never a withheld one", async () => {
    const { deps, requests } = harness({ plan: [planJson()], write: [draftJson()], review: [reviewJson()] });
    const result = succeeded(await runCvPipeline(deps, { ...INPUT, excludeExamples: ["Alder"] }));
    const [plan, write] = requests;
    assert.ok(!plan.prompt.user.includes("alder") && !plan.prompt.system.includes("alder"));
    assert.ok(!`${write.prompt.system}${write.prompt.user}`.includes("ALDER-CV-MARKER"));
    assert.equal(result.exampleUsed, "birch", "falls back to the craft example");
    assert.ok(result.reviewerNotes.some((note) => note.includes("craft only")));
  });

  /** Runs with a planner that names `alder` without calling it close, and returns what the writer was shown. */
  const notClose = async (options: HarnessOptions, input: CvPipelineInput = INPUT) => {
    const { deps, requests } = harness({ plan: [planJson({ example: { name: "alder", close: false } })], write: [draftJson()], review: [reviewJson()] }, options);
    const result = succeeded(await runCvPipeline(deps, input));
    return { result, writer: `${requests[1].prompt.system}${requests[1].prompt.user}` };
  };

  it("shows the configured craft example, not the planner's, when the planner calls none close, and says so", async () => {
    const { result, writer } = await notClose({});
    assert.equal(result.exampleUsed, "birch");
    assert.ok(writer.includes("BIRCH-CV-MARKER"));
    assert.ok(!writer.includes("ALDER-CV-MARKER"), "an example the planner did not call close is not its to choose");
    assert.ok(writer.includes("learn only craft from it"));
    assert.ok(result.reviewerNotes.some((note) => note.includes("craft only")));
  });

  it("shows the pack's reference example for craft when no craft example is configured", async () => {
    const { result, writer } = await notClose({ config: { craftExample: "" }, pack: { ...PACK, referenceExample: "birch" } });
    assert.equal(result.exampleUsed, "birch");
    assert.ok(writer.includes("BIRCH-CV-MARKER") && !writer.includes("ALDER-CV-MARKER"));
  });

  it("puts the configured craft example before the pack's reference example", async () => {
    const { result } = await notClose({ config: { craftExample: "Birch" }, pack: { ...PACK, referenceExample: "alder" } });
    assert.equal(result.exampleUsed, "birch");
  });

  it("shows no example when none is close and no craft example is named", async () => {
    const { result, writer } = await notClose({ config: { craftExample: "" } });
    assert.equal(result.exampleUsed, null);
    assert.ok(writer.includes("No finished example is available"));
    assert.ok(!writer.includes("ALDER-CV-MARKER") && !writer.includes("BIRCH-CV-MARKER"));
  });

  it("never shows a withheld craft example, configured or from the pack", async () => {
    const withheld = { ...INPUT, excludeExamples: ["birch"] };
    for (const options of [{}, { config: { craftExample: "" }, pack: { ...PACK, referenceExample: "birch" } }]) {
      const { result, writer } = await notClose(options, withheld);
      assert.equal(result.exampleUsed, null);
      assert.ok(!writer.includes("BIRCH-CV-MARKER") && !writer.includes("ALDER-CV-MARKER"));
    }
  });

  it("runs without an example when none is left", async () => {
    const { deps } = harness({ plan: [planJson()], write: [draftJson()], review: [reviewJson()] });
    const result = succeeded(await runCvPipeline(deps, { ...INPUT, excludeExamples: ["alder", "birch"] }));
    assert.equal(result.exampleUsed, null);
    assert.equal(result.status, "ready");
  });
});

describe("runCvPipeline: facts handed to the writer", () => {
  const heading: Fact = { id: "e0.s0.h", scope: "project:e0.s0", text: "Depot map HEADING-MARKER", kind: "heading" };
  const inProject = fact("e0.s0.b0", "project:e0.s0", "Drew the depot map used by 12 drivers.");
  const pack: Pack = {
    ...PACK,
    roles: [{ ...PACK.roles[0], subroles: [{ id: "e0.s0", heading: heading.text, factIds: [heading.id, inProject.id] }] }, PACK.roles[1]],
    facts: { ...PACK.facts, [heading.id]: heading, [inProject.id]: inProject },
  };

  it("adds a project's heading fact when the plan takes any fact of that project", async () => {
    const { deps, requests } = harness({ plan: [planJson({ factIds: ["e0.b0", "e0.s0.b0"] })], write: [draftJson()], review: [reviewJson()] });
    succeeded(await runCvPipeline({ ...deps, pack }, INPUT));
    assert.ok(requests[1].prompt.user.includes("[e0.s0.h] Depot map HEADING-MARKER"), "the heading is a selected fact, not only a label");
    assert.ok(requests[1].prompt.user.includes("[e0.s0.b0]"));
  });

  it("shows no heading of a project the plan took nothing from", async () => {
    const { deps, requests } = harness({ plan: [planJson()], write: [draftJson()], review: [reviewJson()] });
    succeeded(await runCvPipeline({ ...deps, pack }, INPUT));
    assert.ok(!requests[1].prompt.user.includes("HEADING-MARKER"));
  });
});

describe("runCvPipeline: role kind", () => {
  it("uses a forced role kind whatever the planner answers", async () => {
    const { deps, requests } = harness({ plan: [planJson()], write: [draftJson()], review: [reviewJson()] });
    const result = succeeded(await runCvPipeline(deps, { ...INPUT, roleKind: "field-hourly" }));
    assert.equal(result.roleKind, "field-hourly");
    assert.ok(requests[1].prompt.system.includes("Hourly work") || requests[1].prompt.user.includes("Hourly work"));
  });

  it("refuses an unknown forced role kind before calling any model", async () => {
    const { deps, requests } = harness({});
    const result = await runCvPipeline(deps, { ...INPUT, roleKind: "astronaut" });
    assert.ok(!result.ok);
    assert.equal(result.status, 422);
    assert.equal(requests.length, 0);
  });
});

describe("runCvPipeline: check, review, one revision", () => {
  it("revises once when the code check finds something, and is ready when the recheck is clean", async () => {
    const { deps, requests } = harness({
      plan: [planJson()],
      write: [draftJson({ e0: [["E0-A with ZERO-DOWNTIME", 5], ["E0-B", 3]] })],
      review: [reviewJson()],
      revise: [draftJson()],
    });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "ready");
    assert.deepEqual(requests.map((request) => request.step), ["plan", "write", "review", "revise", "verify"]);
    assert.ok(requests[3].prompt.user.includes("absolute_unsupported") || requests[3].prompt.user.includes("unsupported absolute"));
    assert.deepEqual(result.curatedJson, { bullets: ["E0-A", "E0-B", "E1-A"] });
  });

  it("revises for reviewer problems alone, and lists none that the revision removed", async () => {
    const { deps, requests } = harness({
      plan: [planJson()],
      write: [draftJson({ summary: "I am a results-driven engineer." })],
      review: [reviewJson([{ where: "cv.summary", kind: "generic", quote: "results-driven engineer", problem: "Any candidate could say this." }])],
      revise: [draftJson()],
    });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "ready");
    assert.ok(requests[3].prompt.user.includes("Any candidate could say this."));
    assert.deepEqual(result.reviewerNotes, []);
  });

  it("marks the draft needs_review when an error survives the one revision, and does not revise again", async () => {
    const stubborn = draftJson({ e0: [["E0-A with INVENTED-42", 5], ["E0-B", 3]] });
    const { deps, requests } = harness({ plan: [planJson()], write: [stubborn], review: [reviewJson()], revise: [stubborn] });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "needs_review");
    assert.deepEqual(codes(result), ["number_untraced@cv.e0.b0"]);
    assert.equal(requests.filter((request) => request.step === "revise").length, 1);
  });

  it("is ready with warnings only", async () => {
    const warned = draftJson({ e0: [["E0-A WARNME", 5], ["E0-B", 3]] });
    const { deps } = harness({ plan: [planJson()], write: [warned], review: [reviewJson()], revise: [warned] });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "ready");
    assert.deepEqual(codes(result, "warn"), ["first_person_in_bullet@cv.e0.b0"]);
  });

  it("keeps the first draft when the revision has more errors", async () => {
    const { deps } = harness({
      plan: [planJson()],
      write: [draftJson({ e0: [["E0-A WARNME", 5], ["E0-B", 3]] })],
      review: [reviewJson()],
      revise: [draftJson({ e0: [["E0-A with INVENTED-42", 5], ["E0-B", 3]] })],
    });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(result.curatedJson, { bullets: ["E0-A WARNME", "E0-B", "E1-A"] });
    assert.deepEqual(codes(result), []);
    assert.ok(result.reviewerNotes.some((note) => note.includes("revision was not kept")));
  });

  it("flags a reviewer problem whose words are still there: blocking kinds as errors, others as warnings", async () => {
    const draft = draftJson({ summary: "I led the migration and I am a results-driven engineer." });
    const { deps } = harness({
      plan: [planJson()],
      write: [draft],
      review: [
        reviewJson([
          { where: "cv.summary", kind: "overclaim", quote: "led the  Migration", problem: "The facts say he helped, not led." },
          { where: "cv.summary", kind: "generic", quote: "results-driven engineer", problem: "Generic." },
          { where: "cv.e0.b0", kind: "voice", quote: "words that are not in the draft", problem: "Stiff." },
        ]),
      ],
      revise: [draft],
    });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "needs_review");
    assert.deepEqual(codes(result), ["review_unresolved@cv.summary"]);
    // The third problem quotes nothing in the draft, so code cannot tell whether the revision dealt with it: it stays, at no line.
    assert.deepEqual(codes(result, "warn"), ["review_unresolved@cv.summary", "review_unresolved@review"]);
    assert.equal(result.reviewerNotes.length, 3);
    assert.ok(result.reviewerNotes[0].includes("The facts say he helped, not led."));
    assert.ok(result.reviewerNotes[2].includes("Stiff."));
  });

  it("keeps a blocking reviewer problem when the revision changed no word: only punctuation, spacing, case or letter form", async () => {
    const problem = { where: "cv.summary", kind: "overclaim", quote: "Led the migration.", problem: "The facts say he helped, not led." };
    for (const revised of ["I led the migration", "I LED the  migration!", "I led - the migration.", "I \uFF4Ced the migration.", "I led the mi\u00ADgration.", "I (led) the migration; and more."]) {
      const { deps } = harness({
        plan: [planJson()],
        write: [draftJson({ summary: "I led the migration." })],
        review: [reviewJson([problem])],
        revise: [draftJson({ summary: revised })],
      });
      const result = succeeded(await runCvPipeline(deps, INPUT));
      assert.equal(result.status, "needs_review", revised);
      assert.deepEqual(codes(result), ["review_unresolved@cv.summary"], revised);
    }
    for (const revised of ["I helped with the migration.", "I led a migration."]) {
      const { deps } = harness({
        plan: [planJson()],
        write: [draftJson({ summary: "I led the migration." })],
        review: [reviewJson([problem])],
        revise: [draftJson({ summary: revised })],
      });
      const result = succeeded(await runCvPipeline(deps, INPUT));
      assert.equal(result.status, "ready", revised);
      assert.deepEqual(result.reviewerNotes, [], revised);
    }
  });

  it("follows a blocking quote that runs over two adjacent lines, each line's words on their own", async () => {
    const problem = { where: "cv.e0.b0", kind: "overclaim", quote: "the harbor. Migration alone", problem: "The facts say he helped." };
    const run = async (revised: Bullet[]) => {
      const { deps } = harness({
        plan: [planJson()],
        write: [draftJson({ e0: [["Led the harbor", 5], ["migration alone", 3]] })],
        review: [reviewJson([problem])],
        revise: [draftJson({ e0: revised })],
      });
      return succeeded(await runCvPipeline(deps, INPUT));
    };
    const still: [Bullet[], string][] = [
      [[["Led the harbor", 5], ["migration alone", 3]], "cv.e0.b0"],
      [[["Led the harbor!", 5], ["Migration - alone.", 3]], "cv.e0.b0"],
      [[["migration alone", 5], ["Led the harbor", 3]], "cv.e0.b0"],
      [[["Led the harbor", 5], ["Moved the ledger", 3]], "cv.e0.b0"],
      [[["Helped at the port", 5], ["migration alone", 3]], "cv.e0.b1"],
    ];
    for (const [revised, where] of still) {
      const result = await run(revised);
      assert.equal(result.status, "needs_review", JSON.stringify(revised));
      assert.deepEqual(codes(result), [`review_unresolved@${where}`], JSON.stringify(revised));
    }
    const fixed = await run([["Helped at the port", 5], ["Moved the ledger", 3]]);
    assert.equal(fixed.status, "ready");
    assert.deepEqual(fixed.reviewerNotes, []);
  });

  it("keeps a reviewer problem with no quote as a warning after a revision, and is still ready", async () => {
    const { deps } = harness({
      plan: [planJson()],
      write: [draftJson({ summary: "FIRST-SUMMARY" })],
      review: [reviewJson([{ where: "cv.summary", kind: "voice", quote: "", problem: "Stiff." }])],
      revise: [draftJson()],
    });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "ready");
    assert.deepEqual(codes(result, "warn"), ["review_unresolved@review"]);
    assert.deepEqual(result.reviewerNotes, ["voice at the draft: Stiff."]);
  });

  it("reports a reviewer problem at the line that holds its words after the revision moved them", async () => {
    const { deps } = harness({
      plan: [planJson()],
      write: [draftJson({ e0: [["E0-A", 5], ["STIFF-WORDS here", 3]] })],
      review: [reviewJson([{ where: "cv.e0.b1", kind: "voice", quote: "STIFF-WORDS", problem: "Stiff." }])],
      revise: [draftJson({ e0: [["STIFF-WORDS here", 3], ["E0-A", 5]] })],
    });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(codes(result, "warn"), ["review_unresolved@cv.e0.b0"]);
    assert.ok(result.reviewerNotes[0].startsWith("voice at cv.e0.b0:"));
  });

  it("drops a reviewer problem whose words were cut to fit the page, and follows one whose line moved up", async () => {
    const { deps } = harness(
      {
        plan: [planJson()],
        write: [draftJson({ e0: [["KEEP-A", 5], ["CUT-ME", 1], ["KEEP-B", 4], ["KEEP-C", 4]] })],
        review: [
          reviewJson([
            { where: "cv.e0.b1", kind: "voice", quote: "CUT-ME", problem: "Stiff." },
            { where: "cv.e0.b3", kind: "generic", quote: "KEEP-C", problem: "Generic." },
          ]),
        ],
        revise: [{ fail: "bad_output" }],
      },
      { roleKinds: [{ ...KIND, maxCvPages: 1 }] }
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(result.curatedJson, { bullets: ["KEEP-A", "KEEP-B", "KEEP-C", "E1-A"] });
    assert.deepEqual(codes(result, "warn"), ["review_unresolved@cv.e0.b2"]);
  });

  it("never loses a blocking reviewer problem to the limit on problems", async () => {
    process.env.CV_PIPELINE_MAX_REVIEW_PROBLEMS = "1";
    try {
      const draft = draftJson({ summary: "I led the migration and I am a results-driven engineer." });
      const { deps } = harness({
        plan: [planJson()],
        write: [draft],
        review: [
          reviewJson([
            { where: "cv.summary", kind: "generic", quote: "results-driven engineer", problem: "Generic." },
            { where: "cv.summary", kind: "overclaim", quote: "led the migration", problem: "Helped, not led." },
          ]),
        ],
        revise: [draft],
      });
      const result = succeeded(await runCvPipeline(deps, INPUT));
      assert.equal(result.status, "needs_review");
      assert.deepEqual(codes(result), ["review_unresolved@cv.summary"]);
    } finally {
      delete process.env.CV_PIPELINE_MAX_REVIEW_PROBLEMS;
    }
  });

  it("reports a reviewer problem at a location the code built, never at one the reviewer wrote", async () => {
    const draft = draftJson({ summary: "I led the migration." });
    const { deps } = harness({
      plan: [planJson()],
      write: [draft],
      review: [
        reviewJson([
          { where: "InventedPrivateClient", kind: "overclaim", quote: "led the migration", problem: "Helped, not led." },
          { where: "cv.summary", kind: "mismatch", quote: "led the migration", problem: "The letter says otherwise." },
        ]),
      ],
      revise: [draft],
    });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(codes(result), ["review_unresolved@review", "review_unresolved@cv.summary"]);
    assert.ok(!JSON.stringify(result.issues.map((issue) => issue.where)).includes("InventedPrivateClient"));
  });

  it("shows the reviewer and the verifier only what will print, under labels the model did not write", async () => {
    const written = withRoles(draftJson(), (roles) => {
      roles.push({ roleId: "PrivateMarkerRole", bullets: bullets("e0", [["UNKNOWN-ROLE-BULLET", 5]]) });
    });
    const { deps, requests } = harness({
      plan: [planJson({ roles: [{ roleId: "e0", treatment: "full" }, { roleId: "e1", treatment: "omit" }] })],
      write: [written],
      review: [reviewJson()],
      unsupported: { "cv.PrivateMarkerRole.b0": "REASON", "cv.e1.b0": "REASON" },
    });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    for (const step of ["review", "verify"] as const) {
      const prompt = requests.find((request) => request.step === step)?.prompt.user ?? "";
      assert.ok(prompt.includes("cv.e0.b0: E0-A"), step);
      assert.ok(!prompt.includes("UNKNOWN-ROLE-BULLET") && !prompt.includes("PrivateMarkerRole"), `${step}: a role the pack does not have`);
      assert.ok(!prompt.includes("E1-A"), `${step}: a role the plan left out`);
    }
    assert.ok(!JSON.stringify(result.issues.map((issue) => issue.where)).includes("PrivateMarkerRole"));
    assert.deepEqual(codes(result), []);
  });

  it("does not take a broken review for a clean one: the draft needs review", async () => {
    const broken = [
      JSON.stringify({ problems: [null, { kind: "overclaim", quote: "build tools" }] }),
      reviewJson([{ where: "cv.summary", kind: "blame", quote: "build tools", problem: "Unknown kind." }]),
      reviewJson([{ where: "cv.summary", kind: "overclaim", quote: "words that are not in the draft", problem: "Says more than the fact." }]),
      reviewJson([{ where: "cv.summary", kind: "overclaim", quote: "", problem: "Says more than the fact." }]),
    ];
    for (const review of broken) {
      const { deps, requests } = harness({ plan: [planJson()], write: [draftJson()], review: [review] });
      const result = succeeded(await runCvPipeline(deps, INPUT));
      assert.equal(result.status, "needs_review", review);
      assert.deepEqual(codes(result), ["step_failed@review"]);
      assert.deepEqual(requests.map((request) => request.step), ["plan", "write", "review", "verify"]);
    }
  });

  it("does not send the plan to the reviewer", async () => {
    const { deps, requests } = harness({ plan: [planJson({ leadWith: "LEADWITH-MARKER", letterAngle: "ANGLE-MARKER" })], write: [draftJson()], review: [reviewJson()] });
    succeeded(await runCvPipeline(deps, INPUT));
    const review = `${requests[2].prompt.system}${requests[2].prompt.user}`;
    assert.ok(!review.includes("LEADWITH-MARKER") && !review.includes("ANGLE-MARKER"));
    assert.ok(review.includes("JD-MARKER"));
  });
});

describe("runCvPipeline: step failures", () => {
  it("fails with 422 when the plan or the draft never became usable, 503 when no model was available", async () => {
    const badPlan = await runCvPipeline(harness({ plan: ["not json"] }).deps, INPUT);
    assert.ok(!badPlan.ok);
    assert.equal(badPlan.status, 422);
    assert.equal(badPlan.steps.length, 1);

    const noModel = await runCvPipeline(harness({ plan: [{ fail: "usage_limit" }] }).deps, INPUT);
    assert.ok(!noModel.ok);
    assert.equal(noModel.status, 503);

    const badDraft = await runCvPipeline(harness({ plan: [planJson()], write: ["{}"] }).deps, INPUT);
    assert.ok(!badDraft.ok);
    assert.equal(badDraft.status, 422);
    assert.equal(badDraft.steps.length, 2);
  });

  it("returns the draft as needs_review when the review could not run, and still revises code issues", async () => {
    const { deps, requests } = harness({
      plan: [planJson()],
      write: [draftJson({ e0: [["E0-A with ZERO-DOWNTIME", 5], ["E0-B", 3]] })],
      review: [{ fail: "timeout" }],
      revise: [draftJson()],
    });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "needs_review");
    assert.deepEqual(codes(result), ["step_failed@review"]);
    assert.deepEqual(requests.map((request) => request.step), ["plan", "write", "review", "revise", "verify"]);
  });

  it("returns the first draft as needs_review when the revision could not run", async () => {
    const { deps } = harness({
      plan: [planJson()],
      write: [draftJson({ e0: [["E0-A with ZERO-DOWNTIME", 5], ["E0-B", 3]] })],
      review: [reviewJson([{ where: "cv.e0.b1", kind: "voice", quote: "", problem: "Stiff." }])],
      revise: [{ fail: "bad_output" }],
    });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "needs_review");
    assert.deepEqual(codes(result).sort(), ["absolute_unsupported@cv.e0.b0", "step_failed@revise"]);
    assert.deepEqual(codes(result, "warn"), ["review_unresolved@review"], "nothing was revised, so every problem remains; one without a quote is tied to no line");
  });

  it("stops with a failure when the caller aborts during any step", async () => {
    for (const script of [
      { plan: [{ fail: "aborted" as const }] },
      { plan: [planJson()], write: [draftJson()], review: [{ fail: "aborted" as const }] },
      { plan: [planJson()], write: [draftJson({ summary: "WARNME" })], review: [reviewJson()], revise: [{ fail: "aborted" as const }] },
      { plan: [planJson()], write: [draftJson()], review: [reviewJson()], verify: [{ fail: "aborted" as const }] },
    ]) {
      const result = await runCvPipeline(harness(script).deps, INPUT);
      assert.ok(!result.ok);
      assert.equal(result.status, 503);
    }
  });

  it("stops with a failure when the caller aborts while the letter is being cut", async () => {
    const { deps } = harness(
      { plan: [planJson()], write: [draftJson({ letter: ["one two three four five six"] })], review: [reviewJson()], trim: [{ fail: "aborted" }] },
      { letterWordsPerPage: 5 }
    );
    const result = await runCvPipeline(deps, INPUT);
    assert.ok(!result.ok);
    assert.equal(result.status, 503);
  });

  it("builds and lays out nothing once the caller has aborted between two model calls", async () => {
    const controller = new AbortController();
    const { deps, layouts } = harness({ plan: [planJson()], write: [draftJson()], review: [reviewJson()] });
    const runStep = deps.runStep;
    deps.runStep = async (request) => {
      const result = await runStep(request);
      if (request.step === "review") controller.abort();
      return result;
    };
    const result = await runCvPipeline(deps, { ...INPUT, signal: controller.signal });
    assert.ok(!result.ok);
    assert.equal(result.status, 503);
    assert.deepEqual(layouts, []);
  });

  it("stops cutting to fit the page once the caller has aborted during a layout", async () => {
    const controller = new AbortController();
    // 7 + 3 = 10 bullets at 4 a page is 3 pages: without the abort, a cut and a second layout would follow.
    const e0: Bullet[] = [["A5", 5], ["B1", 1], ["C4", 4], ["D2", 2], ["E3", 3], ["F3", 3], ["G5", 5]];
    const { deps, layouts } = harness({ plan: [planJson()], write: [draftJson({ e0, e1: [["H2", 2], ["I4", 4], ["J1", 1]] })], review: [reviewJson()] });
    const layout = deps.layout;
    deps.layout = async (docx) => {
      const result = await layout(docx);
      controller.abort();
      return result;
    };
    const result = await runCvPipeline(deps, { ...INPUT, signal: controller.signal });
    assert.ok(!result.ok);
    assert.equal(result.status, 503);
    assert.deepEqual(layouts, ["cv:10"], "no second layout after the abort");
  });

  it("fails with 422 when the documents cannot be built", async () => {
    const { deps } = harness({ plan: [planJson()], write: [draftJson()], review: [reviewJson()] }, { buildThrows: true });
    const result = await runCvPipeline(deps, INPUT);
    assert.ok(!result.ok);
    assert.equal(result.status, 422);
    assert.ok(!result.error.includes("summary"), "the error does not pass builder detail through");
  });
  it("names the failed checks by code and location when a draft the check refused cannot be built, and none of its text", async () => {
    const unprintable = draftJson({ summary: "SECRET-SUMMARY-TEXT" });
    const check = (draft: Draft): Issue[] =>
      draft.cv.summary.text.includes("SECRET") ? [{ code: "structure", severity: "error", where: "cv.summary", message: "This text cannot be printed as written." }] : [];
    const { deps, requests } = harness({ plan: [planJson()], write: [unprintable], review: [reviewJson()], revise: [unprintable] }, { buildThrows: true, check });
    const result = await runCvPipeline(deps, INPUT);
    assert.ok(!result.ok);
    assert.equal(result.status, 422);
    assert.ok(requests.some((request) => request.step === "revise"), "the reviser was told first");
    assert.match(result.error, /structure at cv\.summary/);
    assert.ok(!result.error.includes("SECRET") && !result.error.includes("cannot be printed as written"));
  });
});

describe("runCvPipeline: layout", () => {
  const ten: Bullet[] = [["A5", 5], ["B1", 1], ["C4", 4], ["D2", 2], ["E3", 3], ["F3", 3], ["G5", 5]];

  it("drops the weakest bullets, later ones first on a tie, until the CV fits", async () => {
    // 7 + 3 = 10 bullets at 4 a page is 3 pages with 2 bullets on the last.
    const { deps, layouts } = harness({ plan: [planJson()], write: [draftJson({ e0: ten, e1: [["H2", 2], ["I4", 4], ["J1", 1]] })], review: [reviewJson()] });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "ready");
    assert.equal(result.cv.pages, 2);
    assert.deepEqual(result.curatedJson, { bullets: ["A5", "C4", "D2", "E3", "F3", "G5", "H2", "I4"] });
    assert.deepEqual(layouts.filter((entry) => entry.startsWith("cv")), ["cv:10", "cv:8"]);
  });

  it("cuts a batch at a time when the CV is more than a page over", async () => {
    const many: Bullet[] = Array.from({ length: 13 }, (_, i): Bullet => [`M${i}`, 3]);
    const { deps, layouts } = harness({ plan: [planJson()], write: [draftJson({ e0: many })], review: [reviewJson()] });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.cv.pages, 2);
    assert.deepEqual(layouts.filter((entry) => entry.startsWith("cv")), ["cv:14", "cv:11", "cv:8"]);
  });

  it("sizes the cut for the last page from the configured lines per bullet", async () => {
    // 10 bullets at 4 a page: the last page holds 2 bullets, which the fake layout reports as 4 lines.
    const { deps, layouts } = harness(
      { plan: [planJson()], write: [draftJson({ e0: ten, e1: [["H2", 2], ["I4", 4], ["J1", 1]] })], review: [reviewJson()] },
      { config: { trimLinesPerBullet: 1 } }
    );
    succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(layouts.filter((entry) => entry.startsWith("cv")), ["cv:10", "cv:6"]);
  });

  it("cuts a condensed role's only bullet before a stronger one elsewhere, leaving its title line, but not one that must stay", async () => {
    // 5 bullets at 4 a page: one has to go.
    const e0: Bullet[] = [["A5", 5], ["B4", 4], ["C3", 3], ["D3", 3]];
    const run = async (priority: number): Promise<unknown> => {
      const { deps } = harness({ plan: [planJson()], write: [draftJson({ e0, e1: [["E", priority]] })], review: [reviewJson()] }, { roleKinds: [{ ...KIND, maxCvPages: 1 }] });
      const result = succeeded(await runCvPipeline(deps, INPUT));
      assert.equal(result.status, "ready");
      return result.curatedJson;
    };
    assert.deepEqual(await run(2), { bullets: ["A5", "B4", "C3", "D3"] });
    assert.deepEqual(await run(5), { bullets: ["A5", "B4", "C3", "E"] });
  });

  it("makes an emptied condensed role a title line for the real code check too, and drops its description with the bullet", async () => {
    const checkConfig = await loadCheckConfig("config/cv");
    const written = JSON.parse(draftJson({ e0: [["A5", 5], ["B5", 5], ["C5", 5], ["D5", 5]], e1: [["E2", 2]] }));
    written.cv.roles[1].blurb = { text: "A description line.", factIds: ["e1.b0"] };
    const { deps } = harness({ plan: [planJson()], write: [JSON.stringify(written)], review: [reviewJson()] }, { roleKinds: [{ ...KIND, maxCvPages: 1 }] });
    // Only the structure rules: this file's drafts are not made to pass the others.
    deps.check = (draft, plan, roleKind, input) =>
      checkDraft(draft, plan, PACK, { jobDescription: input.jobDescription, config: checkConfig, roleKind }).filter((issue) => issue.code === "structure");
    const built: { draft: Draft; plan: Plan }[] = [];
    const { build } = deps;
    deps.build = (draft, plan, roleKind) => {
      built.push({ draft, plan });
      return build(draft, plan, roleKind);
    };
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(codes(result), []);
    assert.equal(result.status, "ready");
    const last = built[built.length - 1];
    assert.deepEqual(last.draft.cv.roles[1], { roleId: "e1", bullets: [] });
    assert.deepEqual(last.plan.roles.map((role) => role.treatment), ["full", "line"]);
    assert.deepEqual(built[0].plan.roles.map((role) => role.treatment), ["full", "condensed"], "the plan that was made is not changed");
  });

  it("puts a condensed role's bullet and description back when cutting them breaks a check", async () => {
    const written = JSON.parse(draftJson({ e0: [["A5", 5], ["B5", 5], ["C5", 5], ["D5", 5]], e1: [["E2", 2]] }));
    written.cv.roles[1].blurb = { text: "A description line.", factIds: ["e1.b0"] };
    const check = (draft: Draft): Issue[] => (draft.cv.roles[1].blurb ? [] : [{ code: "qualifier_dropped", severity: "error", where: "cv", message: "gone" }]);
    const { deps } = harness({ plan: [planJson()], write: [JSON.stringify(written)], review: [reviewJson()] }, { check, roleKinds: [{ ...KIND, maxCvPages: 1 }] });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(codes(result), ["cv_over_page_limit@layout.cv"]);
    assert.deepEqual(result.curatedJson, { bullets: ["A5", "B5", "C5", "D5", "E2"] });
  });

  it("never removes a full role's only bullet; a CV that cannot be cut further needs review", async () => {
    const { deps } = harness(
      { plan: [planJson({ roleKind: "field-hourly", roles: [{ roleId: "e0", treatment: "full" }, { roleId: "e1", treatment: "full" }] })], write: [draftJson({ e0: [["ONLY-0", 1]], e1: [["ONLY-1", 1]] })], review: [reviewJson()] },
      { bulletsPerPage: 1 }
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "needs_review");
    assert.deepEqual(codes(result), ["cv_over_page_limit@layout.cv"]);
    assert.deepEqual(result.curatedJson, { bullets: ["ONLY-0", "ONLY-1"] });
  });

  it("never cuts a bullet the writer marked as one that must stay, and reports the pages left over", async () => {
    // 10 bullets at 4 a page is 3 pages. Only B2 may go: every other bullet has the top priority.
    const e0: Bullet[] = [["A5", 5], ["B2", 2], ["C5", 5], ["D5", 5], ["E5", 5], ["F5", 5], ["G5", 5], ["H5", 5], ["I5", 5]];
    const { deps } = harness({ plan: [planJson()], write: [draftJson({ e0, e1: [["J5", 5]] })], review: [reviewJson()] }, { bulletsPerPage: 3 });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "needs_review");
    assert.deepEqual(codes(result), ["cv_over_page_limit@layout.cv"]);
    assert.deepEqual(result.curatedJson, { bullets: ["A5", "C5", "D5", "E5", "F5", "G5", "H5", "I5", "J5"] });
  });

  it("stops after the configured number of cuts and reports the overrun", async () => {
    const many: Bullet[] = Array.from({ length: 13 }, (_, i): Bullet => [`M${i}`, 3]);
    const { deps } = harness({ plan: [planJson()], write: [draftJson({ e0: many })], review: [reviewJson()] }, { config: { maxTrims: 1 } });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "needs_review");
    assert.deepEqual(codes(result), ["cv_over_page_limit@layout.cv"]);
    assert.equal(result.cv.pages, 3);
  });

  it("skips a bullet whose removal would break a check, and cuts the next weakest", async () => {
    const check = (draft: Draft): Issue[] =>
      bulletTexts(draft).some((text) => text.includes("proof of concept"))
        ? []
        : [{ code: "status_qualifier_missing", severity: "error", where: "cv.e0", message: "qualifier lost" }];
    const e0: Bullet[] = [["A5", 5], ["B1 proof of concept", 1], ["C4", 4], ["D2", 2], ["E3", 3], ["F3", 3], ["G5", 5], ["H5", 5]];
    const { deps } = harness({ plan: [planJson()], write: [draftJson({ e0, e1: [["I5", 5]] })], review: [reviewJson()] }, { check });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "ready");
    assert.deepEqual(result.curatedJson, { bullets: ["A5", "B1 proof of concept", "C4", "E3", "F3", "G5", "H5", "I5"] });
  });

  it("refuses a cut that trades one failed check for a new one, even when the count stays level", async () => {
    // The weakest bullet holds an untraced number and the only "proof of concept" another bullet depends on.
    const check = (draft: Draft): Issue[] => {
      const lines = listDraftLines(draft, PACK);
      const issues: Issue[] = lines
        .filter((line) => line.text.includes("INVENTED-42"))
        .map((line) => ({ code: "number_untraced", severity: "error", where: line.where, message: "untraced number" }));
      const needs = lines.find((line) => line.text.includes("NEEDS-QUALIFIER"));
      if (needs && !lines.some((line) => line.text.includes("proof of concept"))) {
        issues.push({ code: "status_qualifier_missing", severity: "error", where: needs.where, message: "qualifier lost" });
      }
      return issues;
    };
    const e0: Bullet[] = [["A5", 5], ["B1 INVENTED-42 proof of concept", 1], ["C4 NEEDS-QUALIFIER", 4], ["D2", 2], ["E3", 3], ["F3", 3], ["G5", 5], ["H5", 5]];
    const written = draftJson({ e0, e1: [["I5", 5]] });
    const { deps } = harness({ plan: [planJson()], write: [written], review: [reviewJson()], revise: [written] }, { check });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(codes(result), ["number_untraced@cv.e0.b1"]);
    assert.deepEqual(result.curatedJson, { bullets: ["A5", "B1 INVENTED-42 proof of concept", "C4 NEEDS-QUALIFIER", "E3", "F3", "G5", "H5", "I5"] });
  });

  it("does not take a failing line that moved up a place for a new failure", async () => {
    const e0: Bullet[] = [["A1", 1], ["B5 INVENTED-42", 5], ["C5", 5], ["D5", 5], ["E5", 5], ["F5", 5], ["G5", 5], ["H5", 5]];
    const written = draftJson({ e0, e1: [["I5", 5]] });
    const { deps } = harness({ plan: [planJson()], write: [written], review: [reviewJson()], revise: [written] });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(codes(result), ["number_untraced@cv.e0.b0"]);
    assert.deepEqual(result.curatedJson, { bullets: ["B5 INVENTED-42", "C5", "D5", "E5", "F5", "G5", "H5", "I5"] });
  });

  it("breaks a tie by where a bullet prints, not by where the writer put it", async () => {
    // The writer lists e1 first; the page follows the master CV, so e1 prints last.
    const written = withRoles(draftJson({ e0: [["A3", 3], ["B3", 3]], e1: [["C3", 3], ["D3", 3]] }), (roles) => roles.reverse());
    const { deps } = harness({ plan: [planJson()], write: [written], review: [reviewJson()] }, { bulletsPerPage: 3, roleKinds: [{ ...KIND, maxCvPages: 1 }] });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(result.curatedJson, { bullets: ["C3", "A3", "B3"] });
  });

  it("never spends a cut on a bullet that will not print", async () => {
    const { deps } = harness(
      {
        plan: [planJson({ roles: [{ roleId: "e0", treatment: "full" }, { roleId: "e1", treatment: "omit" }] })],
        write: [draftJson({ e0: [["A5", 5], ["B4", 4], ["C4", 4]], e1: [["X1", 1], ["Y1", 1]] })],
        review: [reviewJson()],
      },
      { roleKinds: [{ ...KIND, maxCvPages: 1 }] }
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(result.curatedJson, { bullets: ["A5", "B4", "X1", "Y1"] });
  });

  it("needs review when the layout could not be checked, unless configured otherwise", async () => {
    const script = (): Script => ({ plan: [planJson()], write: [draftJson()], review: [reviewJson()] });
    const strict = succeeded(await runCvPipeline(harness(script(), { layoutFails: true }).deps, INPUT));
    assert.equal(strict.status, "needs_review");
    assert.deepEqual(codes(strict), ["layout_unverified@layout.cv", "layout_unverified@layout.letter"]);
    assert.equal(strict.cv.pages, undefined);

    const lenient = succeeded(await runCvPipeline(harness(script(), { layoutFails: true, config: { requireLayout: false } }).deps, INPUT));
    assert.equal(lenient.status, "ready");
    assert.deepEqual(codes(lenient, "warn"), ["layout_unverified@layout.cv", "layout_unverified@layout.letter"]);
  });

  it("reports a single word left on its own line as a warning", async () => {
    const { deps } = harness({ plan: [planJson()], write: [draftJson()], review: [reviewJson()] }, { orphan: true });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "ready");
    assert.deepEqual(codes(result, "warn"), ["orphan_line@layout.cv", "orphan_line@layout.letter"]);
  });

  it("asks once for a shorter letter when it runs over a page, and takes only the letter from the answer", async () => {
    const long = ["one two three four", "five six seven eight"];
    const { deps, requests } = harness(
      {
        plan: [planJson()],
        write: [draftJson({ letter: long })],
        review: [reviewJson()],
        trim: [draftJson({ letter: ["one two three"], e0: [["CHANGED-CV", 5]] })],
      },
      { letterWordsPerPage: 5 }
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "ready");
    assert.equal(result.letterText, "one two three");
    assert.equal(result.letter?.pages, 1);
    assert.deepEqual(result.curatedJson, { bullets: ["E0-A", "E0-B", "E1-A"] }, "the CV is not touched by the letter cut");
    assert.deepEqual(requests.find((request) => request.step === "trim")?.models, ["x/reviser"]);
  });

  it("keeps the longer letter when the shorter one could not be printed, instead of failing the request", async () => {
    const long = ["one two three four", "five six seven eight"];
    const { deps } = harness(
      { plan: [planJson()], write: [draftJson({ letter: long })], review: [reviewJson()], trim: [draftJson({ letter: ["- one two"] })] },
      { letterWordsPerPage: 5 }
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(codes(result), ["letter_over_page_limit@layout.letter"]);
    assert.equal(result.letterText, long.join("\n\n"));
  });

  it("keeps the longer letter when the shorter one takes the combined draft over the line limit", async (t) => {
    const long = ["one two three four five six seven eight"];
    const bullets = (count: number): [string, number][] => Array.from({ length: count }, (_, i) => [`BULLET-${i}`, 5]);
    const written = draftJson({ letter: long, e0: bullets(12), e1: [["E1-A", 5]] });
    const limits = getParseLimits();
    const wants = { wantLetter: true, wantReply: false };
    const maxDraftLines = [...Array(100).keys()].find((n) => parseDraft(written, wants, { ...limits, maxDraftLines: n }).ok);
    assert.ok(maxDraftLines);
    const shorter = draftJson({ letter: ["one two", "three"], e0: bullets(11), e1: [["E1-A", 5]] });
    assert.ok(parseDraft(shorter, wants, { ...limits, maxDraftLines }).ok, "the answer is within the limit on its own");
    process.env.CV_PIPELINE_MAX_DRAFT_LINES = String(maxDraftLines);
    t.after(() => delete process.env.CV_PIPELINE_MAX_DRAFT_LINES);
    const { deps } = harness({ plan: [planJson()], write: [written], review: [reviewJson()], trim: [shorter] }, { letterWordsPerPage: 5 });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.ok(codes(result).includes("letter_over_page_limit@layout.letter"));
    assert.equal(result.letterText, long.join("\n\n"));
  });

  it("keeps the longer letter and needs review when the cut fails, is still too long or breaks a check", async () => {
    const long = ["one two three four", "five six seven eight"];
    for (const trim of [{ fail: "timeout" as const }, draftJson({ letter: ["one two three four five six"] }), draftJson({ letter: ["INVENTED-42"] })]) {
      const { deps } = harness({ plan: [planJson()], write: [draftJson({ letter: long })], review: [reviewJson()], trim: [trim] }, { letterWordsPerPage: 5 });
      const result = succeeded(await runCvPipeline(deps, INPUT));
      assert.equal(result.status, "needs_review");
      assert.deepEqual(codes(result), ["letter_over_page_limit@layout.letter"]);
      assert.equal(result.letterText, long.join("\n\n"));
    }
  });
});

describe("runCvPipeline: prompt boundaries", () => {
  it("fences each prompt with a marker of its own, made after the text it wraps, so no earlier answer can hold it", async () => {
    const long = ["one two three four WARNME", "five six seven eight"];
    const { deps, requests } = harness(
      { plan: [planJson()], write: [draftJson({ letter: long })], review: [reviewJson()], revise: [draftJson({ letter: long })], trim: [draftJson({ letter: ["one two three"] })] },
      { letterWordsPerPage: 5 }
    );
    succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(requests.map((request) => request.step), ["plan", "write", "review", "revise", "trim", "verify"]);
    const used = requests.map((request) => [...new Set([...`${request.prompt.system}\n${request.prompt.user}`.matchAll(/<<<[A-Z_]+_(n7q\d+)\n/g)].map((match) => match[1]))]);
    for (const [i, own] of used.entries()) assert.equal(own.length, 1, `${requests[i].step} uses one marker`);
    assert.equal(new Set(used.flat()).size, requests.length, "no two prompts share a marker");
  });
});

describe("runCvPipeline: the letter's greeting and closing", () => {
  /** A written draft whose letter opens and closes with these words. */
  const framed = (json: string, greeting: string, closing: string): string => {
    const draft = JSON.parse(json);
    return JSON.stringify({ ...draft, letter: { ...draft.letter, greeting, closing } });
  };
  const CLAIM = "I managed a department";

  it("never checks, reviews or builds a greeting or closing that is not in a closed form: written, revised or shortened", async () => {
    const long = ["one two three four WARNME", "five six seven eight"];
    const seen: string[] = [];
    const check = (draft: Draft): Issue[] => {
      if (draft.letter) seen.push(draft.letter.greeting, draft.letter.closing);
      return markerCheck(draft);
    };
    const { deps } = harness(
      {
        plan: [planJson()],
        write: [framed(draftJson({ letter: long }), `Dear team, ${CLAIM},`, CLAIM)],
        review: [reviewJson()],
        revise: [framed(draftJson({ letter: long }), "Dear Fernhollow Freight team,", `Regards, ${CLAIM}`)],
        trim: [framed(draftJson({ letter: ["one two three"] }), CLAIM, "regards")],
      },
      { letterWordsPerPage: 5, check }
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.letterText, "one two three", "the shorter letter was taken");
    assert.deepEqual([...new Set(seen)].sort(), ["Dear Fernhollow Freight team,", "Dear Hiring Team,", "Regards,", "Sincerely,"]);
    assert.deepEqual(
      result.reviewerNotes.filter((note) => note.includes("greeting") || note.includes("closing")),
      [
        "The letter's greeting was not in an allowed form, so the default greeting was used.",
        "The letter's closing was not in an allowed form, so the default closing was used.",
      ]
    );
    assert.ok(!JSON.stringify(result.reviewerNotes).includes(CLAIM));
  });

  it("says nothing when the writer's greeting and closing are in form", async () => {
    const { deps } = harness({ plan: [planJson()], write: [draftJson()], review: [reviewJson()] });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(result.reviewerNotes, []);
  });
});

describe("runCvPipeline: a revision that cannot be printed", () => {
  it("keeps the first draft and needs review, instead of failing the request", async () => {
    // A leading list mark passes the marker check here, as it passes the code check's character rule; the document guard refuses it.
    const { deps } = harness({
      plan: [planJson()],
      write: [draftJson({ e0: [["FIRST WARNME", 5]] })],
      review: [reviewJson()],
      revise: [draftJson({ e0: [["- REVISED", 5]] })],
    });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "needs_review");
    assert.deepEqual(codes(result), ["step_failed@revise"]);
    assert.deepEqual(result.curatedJson, { bullets: ["FIRST WARNME", "E1-A"] });
  });
});

describe("runCvPipeline: verify each line against its evidence", () => {
  it("needs review when a line says more than its evidence, names the line, and does not revise again", async () => {
    const { deps, requests } = harness({ plan: [planJson()], write: [draftJson()], review: [reviewJson()], unsupported: { "cv.e0.b1": "REASON-MARKER the fact says about 40." } });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "needs_review");
    assert.deepEqual(codes(result), ["claim_unsupported@cv.e0.b1"]);
    assert.ok(result.issues[0].message.includes("REASON-MARKER") && result.issues[0].message.includes("QUOTE"));
    assert.ok(result.reviewerNotes.some((note) => note.includes("cv.e0.b1") && note.includes("REASON-MARKER")));
    assert.deepEqual(requests.map((request) => request.step), ["plan", "write", "review", "verify"]);
    assert.ok(result.cv.docxBase64, "the draft is still returned");
  });

  it("needs review when the verifier finds a claim in a skill group's label", async () => {
    const written = JSON.parse(draftJson());
    written.cv.skills = [{ category: "Managed a department", items: ["TypeScript"] }];
    const { deps, requests } = harness({ plan: [planJson()], write: [JSON.stringify(written)], review: [reviewJson()], unsupported: { "cv.skills.0": "REASON" } });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.ok(requests.at(-1)?.prompt.user.includes("cv.skills.0: Managed a department: TypeScript"));
    assert.equal(result.status, "needs_review");
    assert.deepEqual(codes(result), ["claim_unsupported@cv.skills.0"]);
  });

  it("gives the verifier the facts behind a skill that is not on the skills list", async () => {
    const { deps, requests } = harness(
      { plan: [planJson()], write: [draftJson()], review: [reviewJson()] },
      { skillEvidence: (draft) => [{ where: "cv.skills.0", skills: [draft.cv.skills[0].items[0]], factIds: ["e1.b0"] }] }
    );
    succeeded(await runCvPipeline(deps, INPUT));
    const verify = requests.at(-1)?.prompt.user ?? "";
    assert.ok(verify.includes("cv.skills.0: Languages: TypeScript  (not on the skills list: TypeScript)  (evidence: e1.b0)"));
    assert.ok(verify.includes("[e1.b0] Answered around 30 customer tickets a day."));
  });

  it("tells the reviewer which printed skills are not on the skills list, so a listed skill no planned fact mentions is not an overclaim", async () => {
    const unlisted = harness(
      { plan: [planJson()], write: [draftJson()], review: [reviewJson()] },
      { skillEvidence: (draft) => [{ where: "cv.skills.0", skills: [draft.cv.skills[0].items[0]], factIds: ["e1.b0"] }] }
    );
    succeeded(await runCvPipeline(unlisted.deps, INPUT));
    const review = unlisted.requests.find((request) => request.step === "review")?.prompt;
    assert.ok(review);
    assert.ok(review.user.includes("cv.skills.0: Languages: TypeScript  (not on the skills list: TypeScript)  (evidence: e1.b0)"));
    assert.match(review.system, /skills list[^\n]*needs no other evidence/);

    const listed = harness({ plan: [planJson()], write: [draftJson()], review: [reviewJson()] });
    succeeded(await runCvPipeline(listed.deps, INPUT));
    const plain = listed.requests.find((request) => request.step === "review")?.prompt.user ?? "";
    assert.ok(plain.includes("cv.skills.0: Languages: TypeScript\n") && !plain.includes("not on the skills list"));
  });

  it("verifies the text that will be sent: after the revision and after the letter is cut", async () => {
    const { deps, requests } = harness(
      {
        plan: [planJson()],
        write: [draftJson({ e0: [["FIRST-DRAFT with ZERO-DOWNTIME", 5]], letter: ["one two three four", "five six seven eight"] })],
        review: [reviewJson()],
        revise: [draftJson({ e0: [["REVISED-BULLET", 5]], letter: ["one two three four", "five six seven eight"] })],
        trim: [draftJson({ letter: ["CUT-LETTER two three"] })],
      },
      { letterWordsPerPage: 5 }
    );
    succeeded(await runCvPipeline(deps, INPUT));
    const verify = requests.at(-1);
    assert.equal(verify?.step, "verify");
    assert.ok(verify.prompt.user.includes("cv.e0.b0: REVISED-BULLET"));
    assert.ok(verify.prompt.user.includes("letter.p0: CUT-LETTER two three"));
    assert.ok(!verify.prompt.user.includes("FIRST-DRAFT") && !verify.prompt.user.includes("five six seven eight"));
  });

  it("verifies only the bullets that survive the cut to fit the page", async () => {
    const { deps, requests } = harness(
      { plan: [planJson()], write: [draftJson({ e0: [["KEEP-A", 5], ["KEEP-B", 4], ["KEEP-C", 4], ["DROPPED-D", 1]] })], review: [reviewJson()] },
      { roleKinds: [{ ...KIND, maxCvPages: 1 }] }
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "ready");
    const verify = requests.at(-1)?.prompt.user ?? "";
    assert.ok(verify.includes("KEEP-C") && !verify.includes("DROPPED-D"));
  });

  it("does not send the plan to the verifier", async () => {
    const { deps, requests } = harness({ plan: [planJson({ leadWith: "LEADWITH-MARKER", letterAngle: "ANGLE-MARKER" })], write: [draftJson()], review: [reviewJson()] });
    succeeded(await runCvPipeline(deps, INPUT));
    const verify = `${requests[3].prompt.system}${requests[3].prompt.user}`;
    assert.ok(!verify.includes("LEADWITH-MARKER") && !verify.includes("ANGLE-MARKER"));
    assert.ok(verify.includes("JD-MARKER"));
  });

  it("needs review when the verifier could not run or skipped a line: an unverified draft is never ready", async () => {
    const skipped = JSON.stringify({ lines: [{ where: "cv.summary", supported: true }] });
    for (const verify of [{ fail: "usage_limit" as const }, { fail: "timeout" as const }, skipped, "Everything is supported."]) {
      const { deps } = harness({ plan: [planJson()], write: [draftJson()], review: [reviewJson()], verify: [verify] });
      const result = succeeded(await runCvPipeline(deps, INPUT));
      assert.equal(result.status, "needs_review");
      assert.deepEqual(codes(result), ["step_failed@verify"]);
    }
  });
});

describe("runCvPipeline: one repair of single lines after the verify step", () => {
  const REPAIR_ON: HarnessOptions = { config: { repair: { maxLines: 20, minOrphans: 0 } } };
  const stepsOf = (requests: { step: PipelineStepName }[]) => requests.map((request) => request.step);
  const bulletsOf = (result: CvPipelineSuccess): unknown => (result.curatedJson as { bullets: string[] }).bullets;

  it("rewrites a line the verifier failed, verifies that line again and is ready when it passes", async () => {
    const { deps, requests } = harness(
      {
        plan: [planJson()],
        write: [draftJson({ e0: [["E0-A", 5], ["E0-B took OVERSTATED 40 minutes", 3]] })],
        review: [reviewJson()],
        unsupportedText: { OVERSTATED: "REASON-MARKER the fact says about 40." },
        repair: [repairJson([{ where: "cv.e0.b1", text: "E0-B took about 40 minutes" }])],
      },
      REPAIR_ON
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));

    assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "verify", "repair", "verify"]);
    assert.equal(result.status, "ready");
    assert.deepEqual(result.issues, []);
    assert.deepEqual(bulletsOf(result), ["E0-A", "E0-B took about 40 minutes", "E1-A"]);
    assert.equal(result.cv.docxBase64, Buffer.from("cv:3").toString("base64"));
    assert.ok(result.reviewerNotes.some((note) => note.includes("cv.e0.b1") && /repaired/i.test(note)), "a note says which line was repaired");
    assert.ok(!result.reviewerNotes.some((note) => note.includes("REASON-MARKER")), "a fault that was fixed is not reported");

    const repair = requests[4];
    assert.deepEqual(repair.models, ["x/repairer"]);
    assert.ok(repair.prompt.user.includes("text: E0-B took OVERSTATED 40 minutes"));
    assert.ok(repair.prompt.user.includes("wrong: [claim_unsupported]") && repair.prompt.user.includes("REASON-MARKER"));
    assert.ok(!repair.prompt.user.includes("text: E0-A"), "a sound line is not sent");
    assert.deepEqual(askedLabels(requests[5].prompt), ["cv.e0.b1"], "only the line that changed is verified again");
    assert.ok(requests[5].prompt.user.includes("cv.e0.b1: E0-B took about 40 minutes"));
    assert.equal(result.steps.length, 6);
  });

  it("rewrites a line the code check still fails after the one revision", async () => {
    const stubborn = draftJson({ e0: [["E0-A with INVENTED-42", 5], ["E0-B", 3]] });
    const { deps, requests } = harness(
      { plan: [planJson()], write: [stubborn], review: [reviewJson()], revise: [stubborn], repair: [repairJson([{ where: "cv.e0.b0", text: "E0-A with about 40" }])] },
      REPAIR_ON
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "revise", "verify", "repair", "verify"]);
    assert.ok(requests[5].prompt.user.includes("wrong: [number_untraced] untraced number"));
    assert.equal(result.status, "ready");
    assert.deepEqual(bulletsOf(result), ["E0-A with about 40", "E0-B", "E1-A"]);
  });

  it("makes no repair call for a blocking reviewer problem alone: the repair is never shown one, and it stands", async () => {
    const led = draftJson({ summary: "I led the migration." });
    const { deps, requests } = harness(
      {
        plan: [planJson()],
        write: [led],
        review: [reviewJson([{ where: "cv.summary", kind: "overclaim", quote: "led the migration", problem: "PROBLEM-MARKER The facts say he helped.", fix: "FIX-MARKER" }])],
        revise: [led],
      },
      REPAIR_ON
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "revise", "verify"]);
    assert.equal(result.status, "needs_review");
    assert.deepEqual(codes(result), ["review_unresolved@cv.summary"]);
  });

  it("repairs the verify fault of a line that also holds a blocking reviewer problem, and keeps the problem whatever the new line says", async () => {
    // The reviewer's point is that the CV shows no training. Dropping "also" takes its quote out of the letter and answers nothing.
    const trained = draftJson({ letter: ["I also trained staff OVERSTATED.", "Closing paragraph."] });
    const { deps, requests } = harness(
      {
        plan: [planJson()],
        write: [trained],
        review: [reviewJson([{ where: "letter.p0", kind: "mismatch", quote: "I also trained staff", problem: "PROBLEM-MARKER The CV shows no training.", fix: "FIX-MARKER" }])],
        revise: [trained],
        unsupportedText: { OVERSTATED: "REASON-MARKER" },
        repair: [repairJson([{ where: "letter.p0", text: "I trained staff." }])],
      },
      REPAIR_ON
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "revise", "verify", "repair", "verify"]);
    const repair = requests[5].prompt;
    assert.ok(repair.user.includes("wrong: [claim_unsupported]") && repair.user.includes("REASON-MARKER"), "the verify fault is sent");
    for (const shown of ["PROBLEM-MARKER", "FIX-MARKER", "reviewer", "mismatch"]) assert.ok(!`${repair.system}\n${repair.user}`.includes(shown), `${shown} is not sent to the repair`);
    assert.ok(result.letterText?.includes("I trained staff."), "the verify fault was repaired");
    assert.equal(result.status, "needs_review");
    assert.deepEqual(codes(result), ["review_unresolved@letter.p0"]);
    assert.ok(result.issues.some((issue) => issue.code === "review_unresolved" && issue.message.includes("PROBLEM-MARKER")));
  });

  // The revision takes the reviewer's words out and puts an unsupported claim in. The repair of that claim writes the words back,
  // and the verifier passes them: it judges evidence, not the never-say list or whether the letter matches the CV.
  const REINTRODUCED = [
    { kind: "avoid_list", where: "cv.e0.b0", quote: "single-handedly rebuilt", written: { e0: [["E0-A single-handedly rebuilt exports", 5]] as Bullet[] }, revised: { e0: [["E0-A rebuilt exports OVERSTATED", 5]] as Bullet[] }, back: "E0-A single-handedly rebuilt exports" },
    { kind: "mismatch", where: "letter.p0", quote: "trained the night staff", written: { letter: ["I trained the night staff."] }, revised: { letter: ["I ran the night shift OVERSTATED."] }, back: "I trained the night staff." },
  ];
  for (const { kind, where, quote, written, revised, back } of REINTRODUCED) {
    it(`reports a blocking ${kind} problem again, once, when the repair writes back the words the revision took out`, async () => {
      const { deps, requests } = harness(
        {
          plan: [planJson()],
          write: [draftJson(written)],
          review: [reviewJson([{ where, kind, quote, problem: "PROBLEM-MARKER", fix: "FIX-MARKER" }])],
          revise: [draftJson(revised)],
          unsupportedText: { OVERSTATED: "REASON-MARKER" },
          repair: [repairJson([{ where, text: back }])],
        },
        REPAIR_ON
      );
      const result = succeeded(await runCvPipeline(deps, INPUT));
      assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "revise", "verify", "repair", "verify"]);
      assert.equal(result.status, "needs_review");
      assert.deepEqual(codes(result), [`review_unresolved@${where}`]);
      assert.equal(result.reviewerNotes.filter((note) => note.includes("PROBLEM-MARKER")).length, 1);
    });

    it(`reports a blocking ${kind} problem that stood before the repair once, whether its words stay or go`, async () => {
      const standing = JSON.parse(JSON.stringify(written).replace(back, `${back} OVERSTATED`)) as DraftSpec;
      for (const text of [back, "Something else entirely"]) {
        const { deps } = harness(
          {
            plan: [planJson()],
            write: [draftJson(standing)],
            review: [reviewJson([{ where, kind, quote, problem: "PROBLEM-MARKER", fix: "FIX-MARKER" }])],
            revise: [draftJson(standing)],
            unsupportedText: { OVERSTATED: "REASON-MARKER" },
            repair: [repairJson([{ where, text }])],
          },
          REPAIR_ON
        );
        const result = succeeded(await runCvPipeline(deps, INPUT));
        assert.equal(result.status, "needs_review", text);
        assert.deepEqual(codes(result), [`review_unresolved@${where}`], text);
      }
    });
  }

  it("makes no repair call when no line is at fault, or when the repair is turned off", async () => {
    const clean = harness({ plan: [planJson()], write: [draftJson()], review: [reviewJson()] }, REPAIR_ON);
    assert.equal(succeeded(await runCvPipeline(clean.deps, INPUT)).status, "ready");
    assert.deepEqual(stepsOf(clean.requests), ["plan", "write", "review", "verify"]);

    const off = harness({ plan: [planJson()], write: [draftJson()], review: [reviewJson()], unsupported: { "cv.e0.b1": "REASON" } }, { config: { repair: { maxLines: 0, minOrphans: 4 } } });
    assert.deepEqual(codes(succeeded(await runCvPipeline(off.deps, INPUT))), ["claim_unsupported@cv.e0.b1"]);
    assert.deepEqual(stepsOf(off.requests), ["plan", "write", "review", "verify"]);
  });

  it("makes no repair call for a fault on something that is not one line: the headline or a skill group", async () => {
    const { deps, requests } = harness({ plan: [planJson()], write: [draftJson()], review: [reviewJson()], unsupported: { "cv.headline": "REASON", "cv.skills.0": "REASON" } }, REPAIR_ON);
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(codes(result), ["claim_unsupported@cv.headline", "claim_unsupported@cv.skills.0"]);
    assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "verify"]);
  });

  it("makes no repair call for a reviewer problem of an advisory kind, or for a warning from the code check", async () => {
    const stiff = draftJson({ e0: [["E0-A", 5], ["STIFF-WORDS here WARNME", 3]] });
    const { deps, requests } = harness(
      { plan: [planJson()], write: [stiff], review: [reviewJson([{ where: "cv.e0.b1", kind: "voice", quote: "STIFF-WORDS", problem: "Stiff." }])], revise: [stiff] },
      REPAIR_ON
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "ready");
    assert.deepEqual(codes(result, "warn"), ["first_person_in_bullet@cv.e0.b1", "review_unresolved@cv.e0.b1"]);
    assert.ok(!stepsOf(requests).includes("repair"));
  });

  it("makes no repair call when the verify step did not complete: nothing could vouch for the lines left alone", async () => {
    const { deps, requests } = harness(
      { plan: [planJson()], write: [draftJson({ summary: "INVENTED-42" })], review: [reviewJson()], revise: [draftJson({ summary: "INVENTED-42" })], verify: [{ fail: "timeout" }] },
      REPAIR_ON
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(codes(result), ["number_untraced@cv.summary", "step_failed@verify"]);
    assert.ok(!stepsOf(requests).includes("repair"));
  });

  it("keeps the error, on the new text, when the verifier fails the replacement too, and does not repair again", async () => {
    const { deps, requests } = harness(
      {
        plan: [planJson()],
        write: [draftJson({ e0: [["E0-A OVERSTATED", 5], ["E0-B", 3]] })],
        review: [reviewJson()],
        unsupportedText: { OVERSTATED: "REASON-MARKER" },
        repair: [repairJson([{ where: "cv.e0.b0", text: "E0-A still OVERSTATED" }])],
      },
      REPAIR_ON
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "verify", "repair", "verify"]);
    assert.equal(result.status, "needs_review");
    assert.deepEqual(codes(result), ["claim_unsupported@cv.e0.b0"]);
    assert.deepEqual(bulletsOf(result), ["E0-A still OVERSTATED", "E0-B", "E1-A"]);
    assert.ok(!result.reviewerNotes.some((note) => /repaired/i.test(note)), "a line that still fails is not called repaired");
    assert.ok(result.reviewerNotes.some((note) => /still at fault/.test(note) && note.includes("cv.e0.b0")), "a note says the line was rewritten");
  });

  it("calls repaired only the lines whose fault is gone, when one replacement passes and another still fails", async () => {
    const { deps } = harness(
      {
        plan: [planJson()],
        write: [draftJson({ e0: [["E0-A OVERSTATED", 5], ["E0-B OVERSTATED", 3]] })],
        review: [reviewJson()],
        unsupportedText: { OVERSTATED: "REASON-MARKER" },
        repair: [repairJson([{ where: "cv.e0.b0", text: "E0-A as the fact has it" }, { where: "cv.e0.b1", text: "E0-B still OVERSTATED" }])],
      },
      REPAIR_ON
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(codes(result), ["claim_unsupported@cv.e0.b1"]);
    const repaired = result.reviewerNotes.filter((note) => /^repaired/i.test(note));
    assert.equal(repaired.length, 1);
    assert.ok(repaired[0].includes("cv.e0.b0") && !repaired[0].includes("cv.e0.b1"));
    const rewritten = result.reviewerNotes.filter((note) => /still at fault/.test(note));
    assert.equal(rewritten.length, 1);
    assert.ok(rewritten[0].includes("cv.e0.b1") && !rewritten[0].includes("cv.e0.b0"));
  });

  it("gives a rejected claim no second opinion when the repair hands back the same words: spaced, capitalised or punctuated otherwise", async () => {
    for (const handedBack of ["Led  the migration", "Led the\nmigration", "led the Migration.", "Led the, migration"]) {
      const { deps, requests, script } = harness(
        {
          plan: [planJson()],
          write: [draftJson({ e0: [["Led the migration", 5], ["E0-B", 3]] })],
          review: [reviewJson()],
          repair: [repairJson([{ where: "cv.e0.b0", text: handedBack }])],
        },
        REPAIR_ON
      );
      // The first verify rejects the claim. A second one, asked about any other string, would pass it.
      const runStep = deps.runStep;
      let verifies = 0;
      deps.runStep = async (request) => {
        if (request.step === "verify") script.verify = [verifyJson(request.prompt, (verifies += 1) === 1 ? { "cv.e0.b0": "REASON-MARKER" } : {})];
        return runStep(request);
      };
      const result = succeeded(await runCvPipeline(deps, INPUT));
      assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "verify", "repair"], `${JSON.stringify(handedBack)}: nothing changed, so nothing is verified again`);
      assert.equal(result.status, "needs_review");
      assert.deepEqual(codes(result), ["claim_unsupported@cv.e0.b0"]);
      assert.deepEqual(bulletsOf(result), ["Led the migration", "E0-B", "E1-A"]);
      assert.ok(!result.reviewerNotes.some((note) => /repaired/i.test(note)));
    }
  });

  it("gives a line changed only by a sign a new verdict on exactly the new text", async () => {
    for (const [unsupported, status] of [["Closed 120 tickets", "ready"], ["Closed 120", "needs_review"]] as const) {
      const { deps, requests } = harness(
        {
          plan: [planJson()],
          write: [draftJson({ e0: [["Closed 120 tickets", 5]] })],
          review: [reviewJson()],
          unsupportedText: { [unsupported]: "REASON" },
          repair: [repairJson([{ where: "cv.e0.b0", text: "Closed 120+ tickets" }])],
        },
        REPAIR_ON
      );
      const result = succeeded(await runCvPipeline(deps, INPUT));
      assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "verify", "repair", "verify"]);
      assert.ok(requests[5].prompt.user.includes("cv.e0.b0: Closed 120+ tickets"));
      assert.equal(result.status, status, unsupported);
      assert.deepEqual(codes(result), status === "ready" ? [] : ["claim_unsupported@cv.e0.b0"]);
    }
  });

  it("judges and prints one string: a draft line the writer spaced oddly is verified as the page holds it", async () => {
    const { deps, requests } = harness({ plan: [planJson()], write: [draftJson({ e0: [["Led  the\tmigration", 5], ["E0-B", 3]] })], review: [reviewJson()] });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.ok(requests.at(-1)!.prompt.user.includes("cv.e0.b0: Led the migration  (evidence: e0.b0)"));
    assert.deepEqual((result.curatedJson as { bullets: string[] }).bullets, ["Led the migration", "E0-B", "E1-A"]);
  });

  it("refuses a replacement that fails a check the old line passed, and then verifies nothing again", async () => {
    const { deps, requests } = harness(
      {
        plan: [planJson()],
        write: [draftJson({ e0: [["E0-A OVERSTATED", 5], ["E0-B", 3]] })],
        review: [reviewJson()],
        unsupportedText: { OVERSTATED: "REASON" },
        repair: [repairJson([{ where: "cv.e0.b0", text: "E0-A with ZERO-DOWNTIME" }])],
      },
      REPAIR_ON
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "verify", "repair"]);
    assert.deepEqual(codes(result), ["claim_unsupported@cv.e0.b0"]);
    assert.deepEqual(bulletsOf(result), ["E0-A OVERSTATED", "E0-B", "E1-A"]);
  });

  it("takes each replacement on its own: a sound one is kept when another is refused", async () => {
    const { deps, requests } = harness(
      {
        plan: [planJson()],
        write: [draftJson({ e0: [["E0-A OVERSTATED", 5], ["E0-B OVERSTATED", 3]] })],
        review: [reviewJson()],
        unsupportedText: { OVERSTATED: "REASON" },
        repair: [repairJson([{ where: "cv.e0.b0", text: "E0-A with ZERO-DOWNTIME" }, { where: "cv.e0.b1", text: "E0-B as the fact has it" }])],
      },
      REPAIR_ON
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(codes(result), ["claim_unsupported@cv.e0.b0"]);
    assert.deepEqual(bulletsOf(result), ["E0-A OVERSTATED", "E0-B as the fact has it", "E1-A"]);
    assert.deepEqual(askedLabels(requests.at(-1)!.prompt), ["cv.e0.b1"]);
  });

  it("goes back to the draft as it was when the replacements take a document over its page limit", async () => {
    const { deps } = harness(
      {
        plan: [planJson()],
        write: [draftJson({ letter: ["one two OVERSTATED", "four five six"] })],
        review: [reviewJson()],
        unsupportedText: { OVERSTATED: "REASON" },
        repair: [repairJson([{ where: "letter.p0", text: "one two three four five six seven eight nine ten" }])],
      },
      { ...REPAIR_ON, letterWordsPerPage: 8 }
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.letterText, "one two OVERSTATED\n\nfour five six");
    assert.equal(result.letter?.pages, 1);
    assert.deepEqual(codes(result), ["claim_unsupported@letter.p0"]);
    assert.ok(result.reviewerNotes.some((note) => /not kept/.test(note)));
  });

  for (const lost of ["the repaired documents cannot be built", "the repaired CV cannot be laid out"] as const) {
    it(`goes back to the draft as it was, with its errors, when ${lost}`, async () => {
      const { deps, requests } = harness(
        {
          plan: [planJson()],
          write: [draftJson({ e0: [["E0-A OVERSTATED", 5], ["E0-B", 3]] })],
          review: [reviewJson()],
          unsupportedText: { OVERSTATED: "REASON" },
          repair: [repairJson([{ where: "cv.e0.b0", text: "E0-A REPAIRED" }])],
        },
        REPAIR_ON
      );
      const { build, layout } = deps;
      let repairedDocx: Buffer | undefined;
      deps.build = async (draft, plan, roleKind) => {
        const repaired = bulletTexts(draft).includes("E0-A REPAIRED");
        if (repaired && lost === "the repaired documents cannot be built") throw new Error("Could not build .docx");
        const built = await build(draft, plan, roleKind);
        // Bytes of its own, so a repaired file returned with the original draft would show.
        if (repaired) built.cvDocx = repairedDocx = Buffer.from("repaired:3");
        return built;
      };
      deps.layout = async (docx) => (docx === repairedDocx ? { ok: false, error: "PDF rendering failed" } : layout(docx));
      const result = succeeded(await runCvPipeline(deps, INPUT));
      assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "verify", "repair"], "nothing is verified again");
      assert.equal(result.status, "needs_review");
      assert.deepEqual(codes(result), ["claim_unsupported@cv.e0.b0"]);
      assert.deepEqual(bulletsOf(result), ["E0-A OVERSTATED", "E0-B", "E1-A"]);
      assert.equal(result.cv.docxBase64, Buffer.from("cv:3").toString("base64"));
      assert.equal(result.cv.pages, 1);
      assert.ok(result.reviewerNotes.some((note) => /not kept/.test(note)));
    });
  }

  it("goes back to the draft as it was, with its errors, when the second verify does not complete", async () => {
    for (const second of [{ fail: "timeout" as const }, "Everything is supported.", JSON.stringify({ lines: [] })]) {
      const { deps, requests, script } = harness(
        {
          plan: [planJson()],
          write: [draftJson({ e0: [["E0-A OVERSTATED", 5], ["E0-B", 3]] })],
          review: [reviewJson()],
          repair: [repairJson([{ where: "cv.e0.b0", text: "E0-A UNVERIFIED-REPLACEMENT" }])],
        },
        REPAIR_ON
      );
      const runStep = deps.runStep;
      let verifies = 0;
      deps.runStep = async (request) => {
        if (request.step === "verify" && (verifies += 1) === 1) script.verify = [verifyJson(request.prompt, { "cv.e0.b0": "REASON" }), second];
        return runStep(request);
      };
      const result = succeeded(await runCvPipeline(deps, INPUT));
      assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "verify", "repair", "verify"]);
      assert.equal(result.status, "needs_review");
      assert.deepEqual(codes(result), ["claim_unsupported@cv.e0.b0"]);
      assert.deepEqual(codes(result, "warn"), ["step_failed@repair"]);
      assert.deepEqual(bulletsOf(result), ["E0-A OVERSTATED", "E0-B", "E1-A"], "no line that was not verified is returned");
      assert.equal(result.cv.docxBase64, Buffer.from("cv:3").toString("base64"));
    }
  });

  it("leaves the lines as they were when the repair step fails or answers about a line it was not shown", async () => {
    const other = repairJson([{ where: "cv.e0.b1", text: "A line nobody asked about" }]);
    for (const repair of [{ fail: "usage_limit" as const }, "Here are the lines.", other]) {
      const { deps, requests } = harness(
        { plan: [planJson()], write: [draftJson({ e0: [["E0-A OVERSTATED", 5], ["E0-B", 3]] })], review: [reviewJson()], unsupportedText: { OVERSTATED: "REASON" }, repair: [repair] },
        REPAIR_ON
      );
      const result = succeeded(await runCvPipeline(deps, INPUT));
      assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "verify", "repair"]);
      assert.deepEqual(codes(result), ["claim_unsupported@cv.e0.b0"]);
      assert.deepEqual(codes(result, "warn"), ["step_failed@repair"]);
      assert.deepEqual(bulletsOf(result), ["E0-A OVERSTATED", "E0-B", "E1-A"]);
    }
  });

  it("fails the run when the caller aborts during the repair, before the rebuild or during the verify that follows", async () => {
    const script = (repair: Scripted): Script => ({
      plan: [planJson()],
      write: [draftJson({ e0: [["E0-A OVERSTATED", 5], ["E0-B", 3]] })],
      review: [reviewJson()],
      unsupportedText: { OVERSTATED: "REASON" },
      repair: [repair],
    });
    const replacement = repairJson([{ where: "cv.e0.b0", text: "E0-A as the fact has it" }]);

    const during = harness(script({ fail: "aborted" }), REPAIR_ON);
    const first = await runCvPipeline(during.deps, INPUT);
    assert.ok(!first.ok);
    assert.equal(first.status, 503);

    const controller = new AbortController();
    const before = harness(script(replacement), REPAIR_ON);
    const runStep = before.deps.runStep;
    before.deps.runStep = async (request) => {
      const result = await runStep(request);
      if (request.step === "repair") controller.abort();
      return result;
    };
    const second = await runCvPipeline(before.deps, { ...INPUT, signal: controller.signal });
    assert.ok(!second.ok);
    assert.equal(second.status, 503);
    assert.deepEqual(before.layouts, ["cv:3", "letter:4"], "nothing is built or laid out after the abort");
    assert.deepEqual(stepsOf(before.requests), ["plan", "write", "review", "verify", "repair"]);

    const after = harness(script(replacement), REPAIR_ON);
    const scripted = after.deps.runStep;
    let verifies = 0;
    after.deps.runStep = async (request) => {
      if (request.step === "verify" && (verifies += 1) === 2) after.script.verify = [{ fail: "aborted" }];
      return scripted(request);
    };
    const third = await runCvPipeline(after.deps, INPUT);
    assert.ok(!third.ok);
    assert.equal(third.status, 503);

    // The second verify answers in full, and the caller has gone by the time it does.
    const gone = new AbortController();
    const late = harness(script(replacement), REPAIR_ON);
    const answered = late.deps.runStep;
    let asked = 0;
    late.deps.runStep = async (request) => {
      const result = await answered(request);
      if (request.step === "verify" && (asked += 1) === 2) gone.abort();
      return result;
    };
    const fourth = await runCvPipeline(late.deps, { ...INPUT, signal: gone.signal });
    assert.ok(!fourth.ok, "a repair verified for a caller who has gone is not returned");
    assert.equal(fourth.status, 503);
  });

  it("verifies the headline again when a replacement changes the facts the draft cites", async () => {
    const { deps, requests } = harness(
      {
        plan: [planJson()],
        write: [draftJson({ e0: [["E0-A OVERSTATED", 5], ["E0-B", 3]] })],
        review: [reviewJson()],
        unsupportedText: { OVERSTATED: "REASON" },
        repair: [repairJson([{ where: "cv.e0.b0", text: "E0-A ran the handover", factIds: ["e0.b1"] }])],
      },
      REPAIR_ON
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "ready");
    assert.deepEqual(askedLabels(requests.at(-1)!.prompt), ["cv.headline", "cv.e0.b0"]);
    assert.ok(requests.at(-1)!.prompt.user.includes("cv.e0.b0: E0-A ran the handover  (evidence: e0.b1)"));
  });

  it("verifies a skill group again when a replacement changes the group's evidence", async () => {
    const { deps, requests } = harness(
      {
        plan: [planJson()],
        write: [draftJson({ e0: [["E0-A OVERSTATED", 5], ["E0-B", 3]] })],
        review: [reviewJson()],
        unsupportedText: { OVERSTATED: "REASON" },
        repair: [repairJson([{ where: "cv.e0.b0", text: "E0-A REPAIRED" }])],
      },
      {
        ...REPAIR_ON,
        skillEvidence: (draft) => [{ where: "cv.skills.0", skills: ["TypeScript"], factIds: draft.cv.roles[0].bullets?.[0].text.includes("REPAIRED") ? ["e0.b1"] : ["e0.b0"] }],
      }
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "ready");
    assert.deepEqual(askedLabels(requests.at(-1)!.prompt), ["cv.headline", "cv.e0.b0", "cv.skills.0"]);
  });

  it("goes back to the draft as it was when the repair leaves more at fault than it found", async () => {
    // One line was at fault. The second verify fails its replacement and the headline too.
    const { deps, script } = harness(
      {
        plan: [planJson()],
        write: [draftJson({ e0: [["E0-A OVERSTATED", 5], ["E0-B", 3]] })],
        review: [reviewJson()],
        repair: [repairJson([{ where: "cv.e0.b0", text: "E0-A ran the handover", factIds: ["e0.b1"] }])],
      },
      REPAIR_ON
    );
    const runStep = deps.runStep;
    let verifies = 0;
    deps.runStep = async (request) => {
      if (request.step === "verify") {
        verifies += 1;
        script.verify = [verifyJson(request.prompt, verifies === 1 ? { "cv.e0.b0": "FIRST-REASON" } : { "cv.e0.b0": "SECOND-REASON", "cv.headline": "HEADLINE-REASON" })];
      }
      return runStep(request);
    };
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(verifies, 2);
    assert.deepEqual(codes(result), ["claim_unsupported@cv.e0.b0"]);
    assert.ok(result.issues[0].message.includes("FIRST-REASON"));
    assert.deepEqual(bulletsOf(result), ["E0-A OVERSTATED", "E0-B", "E1-A"]);
    assert.ok(result.reviewerNotes.some((note) => /not kept/.test(note)));
  });

  it("never returns ready with a claim line the verifier did not pass on its final text", async () => {
    // The second verify passes the replacement but fails the headline, which it judges against the facts now cited.
    const { deps, requests, script } = harness(
      {
        plan: [planJson()],
        write: [draftJson({ e0: [["E0-A OVERSTATED", 5], ["E0-B", 3]] })],
        review: [reviewJson()],
        repair: [repairJson([{ where: "cv.e0.b0", text: "E0-A ran the handover", factIds: ["e0.b1"] }])],
      },
      REPAIR_ON
    );
    const runStep = deps.runStep;
    let verifies = 0;
    deps.runStep = async (request) => {
      if (request.step === "verify") {
        verifies += 1;
        script.verify = [verifyJson(request.prompt, verifies === 1 ? { "cv.e0.b0": "REASON" } : { "cv.headline": "HEADLINE-REASON" })];
      }
      return runStep(request);
    };
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(verifies, 2);
    assert.equal(result.status, "needs_review");
    assert.equal(requests.filter((request) => request.step === "repair").length, 1);
    assert.ok(result.issues.every((issue) => issue.severity !== "error" || issue.code === "claim_unsupported"));
    assert.ok(result.issues.length > 0);
  });
});

describe("runCvPipeline: lines that end in a single word are shortened in the one repair", () => {
  const on = (minOrphans: number, maxLines = 20): HarnessOptions => ({ config: { repair: { maxLines, minOrphans } }, orphanWord: "tail." });
  const stepsOf = (requests: { step: PipelineStepName }[]) => requests.map((request) => request.step);
  const bulletsOf = (result: CvPipelineSuccess): unknown => (result.curatedJson as { bullets: string[] }).bullets;
  const ragged = (spec: DraftSpec = {}) => draftJson({ e0: [["E0-A runs on to a tail.", 5], ["E0-B", 3]], e1: [["E1-A runs on to a tail.", 2]], letter: ["Opening paragraph.", "Closing runs to a tail."], ...spec });
  const scripted = (write: string, repair: Parameters<typeof repairJson>[0]): Script => ({ plan: [planJson()], write: [write], review: [reviewJson()], repair: [repairJson(repair)] });
  const TIGHT = [
    { where: "cv.e0.b0", text: "E0-A runs to a tail" },
    { where: "cv.e1.b0", text: "E1-A runs to a tail", factIds: ["e1.b0"] },
    { where: "letter.p1", text: "Closing runs short." },
  ];

  it("makes no repair call for them alone when there are fewer than the setting asks for", async () => {
    const { deps, requests } = harness({ plan: [planJson()], write: [ragged()], review: [reviewJson()] }, on(4));
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "verify"]);
    assert.equal(result.status, "ready");
    assert.deepEqual(codes(result, "warn"), ["orphan_line@layout.cv", "orphan_line@layout.cv", "orphan_line@layout.letter"]);
  });

  it("asks for each to be shortened when there are enough, verifies the new lines and keeps them", async () => {
    const { deps, requests } = harness(scripted(ragged(), TIGHT), on(3));
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "verify", "repair", "verify"]);
    const asked = requests[4].prompt.user;
    for (const label of ["cv.e0.b0", "cv.e1.b0", "letter.p1"]) assert.ok(asked.includes(label), label);
    assert.equal(asked.match(/shorten: its last printed line holds only "tail\."/g)?.length, 3);
    assert.ok(!asked.includes("E0-B") && !asked.includes("wrong:"), "only the lines that end in one word are sent, and nothing is called wrong");
    assert.deepEqual(askedLabels(requests[5].prompt), ["cv.e0.b0", "cv.e1.b0", "letter.p1"]);
    assert.equal(result.status, "ready");
    assert.deepEqual(result.issues, [], "the single-word last lines are gone");
    assert.deepEqual(bulletsOf(result), ["E0-A runs to a tail", "E0-B", "E1-A runs to a tail"]);
    assert.equal(result.letterText, "Opening paragraph.\n\nClosing runs short.");
    assert.ok(result.reviewerNotes.some((note) => /shortened/i.test(note) && note.includes("cv.e0.b0") && note.includes("letter.p1")));
  });

  it("sends even one along when a line at fault is being repaired anyway", async () => {
    const write = ragged({ e0: [["E0-A runs on to a tail.", 5], ["E0-B with INVENTED-42", 3]], e1: [["E1-A", 2]], letter: ["Opening paragraph."] });
    const { deps, requests } = harness(
      { ...scripted(write, [{ where: "cv.e0.b1", text: "E0-B with about 40" }, TIGHT[0]]), revise: [write] },
      on(4)
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "revise", "verify", "repair", "verify"]);
    assert.equal(result.status, "ready");
    assert.deepEqual(result.issues, []);
    assert.deepEqual(bulletsOf(result), ["E0-A runs to a tail", "E0-B with about 40", "E1-A"]);
  });

  it("puts the original line back when the verifier fails its shortened form, and is still ready", async () => {
    const tight = [{ where: "cv.e0.b0", text: "E0-A OVERSTATED tail" }, TIGHT[1], TIGHT[2]];
    const { deps, requests, layouts } = harness({ ...scripted(ragged(), tight), unsupportedText: { OVERSTATED: "REASON-MARKER" } }, on(3));
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "verify", "repair", "verify"], "no third verify: the original already passed");
    assert.equal(result.status, "ready");
    assert.deepEqual(codes(result), []);
    assert.deepEqual(codes(result, "warn"), ["orphan_line@layout.cv"], "the line that was put back still ends in one word");
    assert.deepEqual(bulletsOf(result), ["E0-A runs on to a tail.", "E0-B", "E1-A runs to a tail"]);
    assert.ok(!result.reviewerNotes.some((note) => note.includes("REASON-MARKER") || note.includes("unsupported at")));
    assert.equal(layouts.filter((entry) => entry.startsWith("cv:")).length, 3, "the documents are laid out again with the line put back");
  });

  it("returns the draft as it was, laid out no third time, when every shortened line is put back", async () => {
    const write = ragged({ e1: [["E1-A", 2]], letter: ["Opening paragraph."] });
    const { deps, layouts } = harness({ ...scripted(write, [{ where: "cv.e0.b0", text: "E0-A OVERSTATED tail" }]), unsupportedText: { OVERSTATED: "REASON" } }, on(1));
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "ready");
    assert.deepEqual(bulletsOf(result), ["E0-A runs on to a tail.", "E0-B", "E1-A"]);
    assert.equal(layouts.filter((entry) => entry.startsWith("cv:")).length, 2);
    assert.ok(!result.reviewerNotes.some((note) => /shortened|repaired|unsupported/i.test(note)));
  });

  it("puts the original back and keeps the repair of a line at fault made in the same call", async () => {
    const write = ragged({ e0: [["E0-A runs on to a tail.", 5], ["E0-B took OVERSTATED 40 minutes", 3]], e1: [["E1-A", 2]], letter: ["Opening paragraph."] });
    const { deps } = harness(
      { ...scripted(write, [{ where: "cv.e0.b1", text: "E0-B took about 40 minutes" }, { where: "cv.e0.b0", text: "E0-A OVERSTATED tail" }]), unsupportedText: { OVERSTATED: "REASON" } },
      on(4)
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "ready");
    assert.deepEqual(codes(result), []);
    assert.deepEqual(bulletsOf(result), ["E0-A runs on to a tail.", "E0-B took about 40 minutes", "E1-A"]);
  });

  it("keeps the original when the shortened form is no shorter, cites other facts or fails the code check", async () => {
    const replies = [
      { where: "cv.e0.b0", text: "E0-A runs on and on to a tail" },
      { where: "cv.e1.b0", text: "E1-A runs to a tail", factIds: ["e1.b0", "e0.b0"] },
      { where: "letter.p1", text: "Closing INVENTED-42." },
    ];
    const { deps, requests } = harness(scripted(ragged(), replies), on(3));
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "verify", "repair"], "nothing changed, so nothing is verified again");
    assert.equal(result.status, "ready");
    assert.deepEqual(codes(result), []);
    assert.deepEqual(bulletsOf(result), ["E0-A runs on to a tail.", "E0-B", "E1-A runs on to a tail."]);
    assert.equal(result.letterText, "Opening paragraph.\n\nClosing runs to a tail.");
  });

  it("sends only a line that holds no number, qualifier or absolute, and counts only those", async () => {
    const config = await loadCheckConfig(join(process.cwd(), "config/cv"));
    const write = ragged({ e0: [["Never missed a handoff and never lost a tail.", 5], ["Wrote the handover guide for the tail.", 3]], e1: [["E1-A", 2]], letter: ["Opening paragraph."] });
    const may = (text: string) => mayShorten(text, config);
    const { deps, requests } = harness(scripted(write, [{ where: "cv.e0.b1", text: "Wrote the handover guide" }]), { ...on(1), mayShorten: may });
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.ok(requests[4].prompt.user.includes("cv.e0.b1") && !requests[4].prompt.user.includes("cv.e0.b0"));
    assert.equal(result.status, "ready");
    assert.deepEqual(bulletsOf(result), ["Never missed a handoff and never lost a tail.", "Wrote the handover guide", "E1-A"]);
    assert.deepEqual(codes(result, "warn"), ["orphan_line@layout.cv"], "the other line keeps its single-word last line");

    const two = harness({ plan: [planJson()], write: [write], review: [reviewJson()] }, { ...on(2), mayShorten: may });
    succeeded(await runCvPipeline(two.deps, INPUT));
    assert.deepEqual(stepsOf(two.requests), ["plan", "write", "review", "verify"], "one line that may be shortened is not two");
  });

  it("fails the run when the caller aborts as the repair answers, whatever it answered", async () => {
    const replies: Scripted[] = [repairJson([{ where: "cv.e0.b0", text: "E0-A runs on and on to a tail" }]), repairJson([]), { fail: "bad_output" }, repairJson(TIGHT)];
    for (const reply of replies) {
      const controller = new AbortController();
      const { deps, layouts } = harness({ ...scripted(ragged(), []), repair: [reply] }, on(3));
      const { runStep } = deps;
      deps.runStep = async (request) => {
        const answered = await runStep(request);
        if (request.step === "repair") controller.abort();
        return answered;
      };
      const result = await runCvPipeline(deps, { ...INPUT, signal: controller.signal });
      assert.ok(!result.ok, JSON.stringify(reply));
      assert.equal(result.status, 503);
      assert.equal(layouts.length, 2, "nothing is laid out after the abort");
    }
  });

  describe("a caller who aborts while the repaired documents are built or laid out", () => {
    type Call = "build" | "cv" | "letter";
    /** Runs `script` and aborts as the `nth` build, CV layout or letter layout of the run finishes. `pages`: what that layout then reports. */
    const abortedDuring = async (script: Script, call: Call, nth: number, pages?: number) => {
      const controller = new AbortController();
      const { deps } = harness(script, on(3));
      const seen: Record<Call, number> = { build: 0, cv: 0, letter: 0 };
      const { build, layout } = deps;
      deps.build = async (...args) => {
        const built = await build(...args);
        if ((seen.build += 1) === nth && call === "build") controller.abort();
        return built;
      };
      deps.layout = async (docx) => {
        const laid = await layout(docx);
        const kind = docx.toString().startsWith("cv:") ? "cv" : "letter";
        const hit = (seen[kind] += 1) === nth && call === kind;
        if (hit) controller.abort();
        return hit && pages !== undefined && laid.ok ? { ...laid, inspection: { ...laid.inspection, pages } } : laid;
      };
      return { result: await runCvPipeline(deps, { ...INPUT, signal: controller.signal }), seen };
    };
    const cancelled = (result: Awaited<ReturnType<typeof runCvPipeline>>, when: string) => {
      assert.ok(!result.ok, `${when}: a cancelled run returns no documents`);
      assert.equal(result.status, 503, when);
    };
    // Every line is sound, so without the abort each of these runs ends `ready`.
    const shortenedAll = () => scripted(ragged(), TIGHT);
    const onePutBack = (): Script => ({ ...scripted(ragged(), [{ where: "cv.e0.b0", text: "E0-A OVERSTATED tail" }, TIGHT[1], TIGHT[2]]), unsupportedText: { OVERSTATED: "REASON" } });

    it("fails the run and starts nothing more: during the build, the CV layout or the letter layout of the repaired draft", async () => {
      const build = await abortedDuring(shortenedAll(), "build", 2);
      cancelled(build.result, "build");
      assert.deepEqual(build.seen, { build: 2, cv: 1, letter: 1 }, "no layout starts after the build");

      const cv = await abortedDuring(shortenedAll(), "cv", 2);
      cancelled(cv.result, "CV layout");
      assert.deepEqual(cv.seen, { build: 2, cv: 2, letter: 1 }, "the letter layout does not start");

      cancelled((await abortedDuring(shortenedAll(), "letter", 2)).result, "letter layout");
    });

    it("fails the run and starts nothing more: while the draft with an original put back is laid out", async () => {
      const cv = await abortedDuring(onePutBack(), "cv", 3);
      cancelled(cv.result, "CV layout");
      assert.deepEqual(cv.seen, { build: 3, cv: 3, letter: 2 }, "the letter layout does not start");

      cancelled((await abortedDuring(onePutBack(), "letter", 3)).result, "letter layout");
    });

    it("fails the run instead of falling back to the sound draft from before the repair", async () => {
      cancelled((await abortedDuring(shortenedAll(), "cv", 2, 3)).result, "a repaired CV that no longer fits");
      cancelled((await abortedDuring(onePutBack(), "cv", 3, 3)).result, "a restored CV that no longer fits");
    });
  });

  it("goes back to the draft as it was when an original put back takes the draft over a limit its shortened form made room under", async (t) => {
    const write = ragged({ e0: [["E0-A runs on to a tail.", 5], ["E0-B OVERSTATED", 3]], e1: [["E1-A", 2]], letter: [`Opening ${"z".repeat(700)}.`] });
    const first = parseDraft(write, { wantLetter: true, wantReply: false });
    assert.ok(first.ok);
    // The draft is exactly at the limit. The shortened line gives up three characters and the mended one takes three.
    const limit = JSON.stringify(first.data).length;
    assert.ok(write.length <= limit, "the writer's answer is itself within the limit");
    process.env.CV_PIPELINE_MAX_ANSWER_CHARS = String(limit);
    t.after(() => delete process.env.CV_PIPELINE_MAX_ANSWER_CHARS);
    const { deps, requests } = harness(
      { ...scripted(write, [{ where: "cv.e0.b0", text: "E0-A OVERSTATED tail" }, { where: "cv.e0.b1", text: "E0-B took about 40" }]), unsupportedText: { OVERSTATED: "REASON" } },
      on(1)
    );
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(stepsOf(requests), ["plan", "write", "review", "verify", "repair", "verify"], "both replacements were taken and verified");
    assert.deepEqual(bulletsOf(result), ["E0-A runs on to a tail.", "E0-B OVERSTATED", "E1-A"]);
    assert.deepEqual(codes(result), ["claim_unsupported@cv.e0.b1"]);
    assert.ok(result.reviewerNotes.some((note) => /not kept/.test(note)));
  });

  it("goes back to the draft as it was when the documents no longer fit with an original put back", async () => {
    const tight = [{ where: "cv.e0.b0", text: "E0-A OVERSTATED tail" }, TIGHT[1], TIGHT[2]];
    const layoutsSeen: string[] = [];
    const { deps } = harness({ ...scripted(ragged(), tight), unsupportedText: { OVERSTATED: "REASON" } }, on(3));
    const layout = deps.layout;
    // The third layout of the CV, with the original put back, takes a page too many.
    deps.layout = async (docx) => {
      const laid = await layout(docx);
      layoutsSeen.push(docx.toString());
      const third = layoutsSeen.filter((entry) => entry.startsWith("cv:")).length === 3 && docx.toString().startsWith("cv:");
      return third && laid.ok ? { ...laid, inspection: { ...laid.inspection, pages: 3 } } : laid;
    };
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "ready");
    assert.equal(result.cv.pages, 1);
    assert.deepEqual(bulletsOf(result), ["E0-A runs on to a tail.", "E0-B", "E1-A runs on to a tail."]);
    assert.equal(result.letterText, "Opening paragraph.\n\nClosing runs to a tail.");
    assert.ok(result.reviewerNotes.some((note) => /not kept/.test(note)));
  });
});

describe("runCvPipeline: a CV well short of its target length", () => {
  const THIN_ON: HarnessOptions = { config: { minCvWordsPercent: 75 } };
  // The printed CV lines of `draftJson()` hold 16 words with these bullets: headline 2, summary 6, bullets 3 + 3, skills 2.
  const SHORT: Bullet[] = [["one two three", 5]];
  const kindWith = (targetCvWords: number): HarnessOptions => ({ ...THIN_ON, roleKinds: [{ ...KIND, targetCvWords }] });
  const short = () => draftJson({ e0: SHORT, e1: [["four five six", 2]] });

  it("warns, sends the warning to the one revision, and is still ready", async () => {
    const { deps, requests } = harness({ plan: [planJson()], write: [short()], review: [reviewJson()], revise: [short()] }, kindWith(100));
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.deepEqual(requests.map((request) => request.step), ["plan", "write", "review", "revise", "verify"]);
    const revise = requests[3].prompt.user;
    assert.match(revise, /- cv \[cv_under_target\] [^\n]*16 words[^\n]*100/);
    assert.match(revise, /cv_under_target[^\n]*never pad/i);
    assert.equal(result.status, "ready", "a short CV alone never needs review");
    assert.deepEqual(codes(result, "warn"), ["cv_under_target@cv"]);
    assert.deepEqual(codes(result), []);
  });

  const LOST: [string, Scripted][] = [
    ["times out", { fail: "timeout" }],
    ["is not a draft", "Here is a longer CV."],
    ["cannot be printed", draftJson({ e0: [["- REVISED", 5]] })],
  ];
  for (const [what, revise] of LOST) {
    it(`keeps the draft with a warning, and is ready, when a revision asked for only because the CV is short ${what}`, async () => {
      const { deps } = harness({ plan: [planJson()], write: [short()], review: [reviewJson()], revise: [revise] }, kindWith(100));
      const result = succeeded(await runCvPipeline(deps, INPUT));
      assert.equal(result.status, "ready");
      assert.deepEqual(codes(result), []);
      assert.deepEqual(codes(result, "warn").sort(), ["cv_under_target@cv", "step_failed@revise"]);
      assert.deepEqual((result.curatedJson as { bullets: string[] }).bullets, ["one two three", "four five six"]);
    });

    it(`needs review when a revision asked for the length and for anything else ${what}`, async () => {
      const reasons: [string, Script][] = [
        ["a warning from the code check", { write: [draftJson({ e0: [["one two WARNME", 5]], e1: [["four five six", 2]] })], review: [reviewJson()] }],
        ["an advisory reviewer problem", { write: [short()], review: [reviewJson([{ where: "cv.e0.b0", kind: "voice", quote: "", problem: "Stiff." }])] }],
      ];
      for (const [reason, script] of reasons) {
        const { deps } = harness({ plan: [planJson()], revise: [revise], ...script }, kindWith(100));
        const result = succeeded(await runCvPipeline(deps, INPUT));
        assert.equal(result.status, "needs_review", reason);
        assert.deepEqual(codes(result), ["step_failed@revise"], reason);
      }
    });
  }

  it("ends the run when the caller aborts a revision asked for only because the CV is short", async () => {
    const { deps } = harness({ plan: [planJson()], write: [short()], review: [reviewJson()], revise: [{ fail: "aborted" }] }, kindWith(100));
    const result = await runCvPipeline(deps, INPUT);
    assert.ok(!result.ok);
    assert.equal(result.status, 503);
  });

  it("no longer warns once the revision brings the CV up to length", async () => {
    const longer = draftJson({ e0: [["one two three", 5], ["a b c d e f g h i j", 4]], e1: [["four five six", 2]] });
    const { deps } = harness({ plan: [planJson()], write: [short()], review: [reviewJson()], revise: [longer] }, kindWith(30));
    const result = succeeded(await runCvPipeline(deps, INPUT));
    assert.equal(result.status, "ready");
    assert.deepEqual(result.issues, []);
    assert.deepEqual((result.curatedJson as { bullets: string[] }).bullets, ["one two three", "a b c d e f g h i j", "four five six"]);
  });

  it("does not warn at the share set, only below it, and counts only what prints", async () => {
    // 16 words: 75% of 21 is 15.75 (not short), 75% of 22 is 16.5 (short).
    const enough = harness({ plan: [planJson()], write: [short()], review: [reviewJson()] }, kindWith(21));
    assert.deepEqual(succeeded(await runCvPipeline(enough.deps, INPUT)).issues, []);
    // Exactly at the share: 16 words are 80% of 20.
    const exact = harness({ plan: [planJson()], write: [short()], review: [reviewJson()] }, { config: { minCvWordsPercent: 80 }, roleKinds: [{ ...KIND, targetCvWords: 20 }] });
    assert.deepEqual(succeeded(await runCvPipeline(exact.deps, INPUT)).issues, []);
    const thin = harness({ plan: [planJson()], write: [short()], review: [reviewJson()], revise: [short()] }, kindWith(22));
    assert.deepEqual(codes(succeeded(await runCvPipeline(thin.deps, INPUT)), "warn"), ["cv_under_target@cv"]);

    // A role the plan omits is not printed, so its 40 words do not count. The letter never counts.
    const wordy = Array.from({ length: 40 }, (_, i) => `w${i}`).join(" ");
    const hidden = draftJson({ e0: SHORT, e1: [[wordy, 2]], letter: [wordy] });
    const omitted = planJson({ roles: [{ roleId: "e0", treatment: "full" }, { roleId: "e1", treatment: "omit", reason: "old" }] });
    const unprinted = harness({ plan: [omitted], write: [hidden], review: [reviewJson()], revise: [hidden] }, { ...kindWith(22), letterWordsPerPage: 100 });
    assert.deepEqual(codes(succeeded(await runCvPipeline(unprinted.deps, INPUT)), "warn"), ["cv_under_target@cv"]);
  });

  it("does not warn when the share is 0", async () => {
    const { deps } = harness({ plan: [planJson()], write: [short()], review: [reviewJson()] }, { config: { minCvWordsPercent: 0 }, roleKinds: [{ ...KIND, targetCvWords: 900 }] });
    assert.deepEqual(succeeded(await runCvPipeline(deps, INPUT)).issues, []);
  });
});

describe("getPipelineConfig", () => {
  const KEYS = [
    "TAILOR_MODEL",
    "CV_PIPELINE_PLAN_MODELS",
    "CV_PIPELINE_WRITE_MODELS",
    "CV_PIPELINE_REVIEW_MODELS",
    "CV_PIPELINE_REVISE_MODELS",
    "CV_PIPELINE_VERIFY_MODELS",
    "CV_PIPELINE_REPAIR_MODELS",
    "CV_PIPELINE_REVISE_EFFORT",
    "CV_PIPELINE_REVISE_MAX_TOKENS",
    "CV_PIPELINE_REVISE_TEMPERATURE",
    "CV_PIPELINE_REPAIR_EFFORT",
    "CV_PIPELINE_REPAIR_MAX_TOKENS",
    "CV_PIPELINE_REPAIR_TEMPERATURE",
    "CV_PIPELINE_REPAIR_MAX_LINES",
    "CV_PIPELINE_REPAIR_MIN_ORPHANS",
    "CV_PIPELINE_MIN_CV_WORDS_PERCENT",
    "CV_PIPELINE_MIN_PLAN_WORDS_PERCENT",
    "CV_PIPELINE_WRITE_EFFORT",
    "CV_PIPELINE_REVIEW_EFFORT",
    "CV_PIPELINE_MAX_TRIMS",
    "CV_PIPELINE_TRIM_BATCH",
    "CV_PIPELINE_TRIM_LINES_PER_BULLET",
    "CV_PIPELINE_BLOCKING_REVIEW_KINDS",
    "CV_PIPELINE_MAX_REVIEW_PROBLEMS",
    "CV_PIPELINE_ATTEMPTS_PER_MODEL",
    "CV_LETTER_MAX_PAGES",
  ];
  const saved = new Map(KEYS.map((key) => [key, process.env[key]]));

  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("reads a model chain and effort per step, falling back to TAILOR_MODEL", () => {
    process.env.TAILOR_MODEL = "anthropic/fallback-model";
    process.env.CV_PIPELINE_WRITE_MODELS = " cli/claude/one , anthropic/two ,";
    process.env.CV_PIPELINE_WRITE_EFFORT = "Low";
    process.env.CV_PIPELINE_MAX_TRIMS = "3";
    process.env.CV_PIPELINE_BLOCKING_REVIEW_KINDS = "overclaim";
    const config = getPipelineConfig();
    assert.deepEqual(config.steps.write.models, ["cli/claude/one", "anthropic/two"]);
    assert.equal(config.steps.write.effort, "low");
    assert.deepEqual(config.steps.plan.models, ["anthropic/fallback-model"]);
    assert.deepEqual(config.steps.verify.models, ["anthropic/fallback-model"]);
    assert.equal(config.steps.plan.effort, undefined);
    assert.equal(config.maxTrims, 3);
    assert.deepEqual(config.blockingReviewKinds, ["overclaim"]);
  });

  it("refuses an effort it does not know", () => {
    process.env.CV_PIPELINE_REVIEW_EFFORT = "enormous";
    assert.throws(() => getPipelineConfig(), /CV_PIPELINE_REVIEW_EFFORT/);
  });

  it("refuses a blocking review kind it does not know, and a list that names none", () => {
    for (const value of ["overclaims,avoid-list,mismtach", "overclaim,mismtach", ",", " , ,"]) {
      process.env.CV_PIPELINE_BLOCKING_REVIEW_KINDS = value;
      assert.throws(() => getPipelineConfig(), /CV_PIPELINE_BLOCKING_REVIEW_KINDS/, value);
    }
    delete process.env.CV_PIPELINE_BLOCKING_REVIEW_KINDS;
    assert.deepEqual(getPipelineConfig().blockingReviewKinds, ["overclaim", "avoid_list", "mismatch"]);
  });

  it("refuses a count that is not a whole number in range, instead of guessing", () => {
    const cases: [string, string][] = [
      ["CV_PIPELINE_MAX_REVIEW_PROBLEMS", "0.5"],
      ["CV_PIPELINE_MAX_REVIEW_PROBLEMS", "0"],
      ["CV_PIPELINE_ATTEMPTS_PER_MODEL", "9999999999999999"],
      ["CV_PIPELINE_ATTEMPTS_PER_MODEL", "two"],
      ["CV_PIPELINE_MAX_TRIMS", "3abc"],
      ["CV_PIPELINE_MAX_TRIMS", "-1"],
      ["CV_PIPELINE_TRIM_BATCH", "1e3"],
      ["CV_PIPELINE_TRIM_LINES_PER_BULLET", "0"],
      ["CV_LETTER_MAX_PAGES", "1.5"],
      ["CV_PIPELINE_REPAIR_MAX_LINES", "-1"],
      ["CV_PIPELINE_REPAIR_MAX_LINES", "2.5"],
      ["CV_PIPELINE_REPAIR_MAX_LINES", "many"],
      ["CV_PIPELINE_REPAIR_MIN_ORPHANS", "-1"],
      ["CV_PIPELINE_REPAIR_MIN_ORPHANS", "1.5"],
      ["CV_PIPELINE_MIN_CV_WORDS_PERCENT", "101"],
      ["CV_PIPELINE_MIN_CV_WORDS_PERCENT", "0.75"],
      ["CV_PIPELINE_MIN_PLAN_WORDS_PERCENT", "1001"],
      ["CV_PIPELINE_MIN_PLAN_WORDS_PERCENT", "1.5"],
    ];
    for (const [key, value] of cases) {
      process.env[key] = value;
      assert.throws(() => getPipelineConfig(), new RegExp(key), `${key}=${value}`);
      delete process.env[key];
    }
  });

  it("reads the lines-per-bullet estimate, 2 unless set", () => {
    assert.equal(getPipelineConfig().trimLinesPerBullet, 2);
    process.env.CV_PIPELINE_TRIM_LINES_PER_BULLET = "3";
    assert.equal(getPipelineConfig().trimLinesPerBullet, 3);
  });

  it("refuses a model chain that is set but names no usable model, instead of falling back", () => {
    process.env.TAILOR_MODEL = "anthropic/fallback-model";
    for (const value of [",", " , ,", "sonnet", "cli/claude/one,nonesuch/model", "anthropic/"]) {
      process.env.CV_PIPELINE_VERIFY_MODELS = value;
      assert.throws(() => getPipelineConfig(), /CV_PIPELINE_VERIFY_MODELS/, value);
    }
  });

  it("refuses a model chain that is there but blank, for every step, and takes TAILOR_MODEL only when it is absent", () => {
    process.env.TAILOR_MODEL = "anthropic/fallback-model";
    for (const step of ["PLAN", "WRITE", "REVIEW", "REVISE", "VERIFY", "REPAIR"]) {
      const key = `CV_PIPELINE_${step}_MODELS`;
      for (const value of ["", " ", "   ", "\t", "\n", ",", " ,\t, "]) {
        process.env[key] = value;
        assert.throws(() => getPipelineConfig(), new RegExp(`^Error: ${key} `), `${key}=${JSON.stringify(value)}`);
      }
      delete process.env[key];
    }
    const { steps } = getPipelineConfig();
    assert.deepEqual(Object.values(steps).map((step) => step.models), Array.from({ length: 6 }, () => ["anthropic/fallback-model"]));
  });

  it("gives the repair step the revise step's settings, each one unless its own variable is set", () => {
    process.env.TAILOR_MODEL = "anthropic/fallback-model";
    process.env.CV_PIPELINE_REVISE_MODELS = "cli/claude/reviser";
    process.env.CV_PIPELINE_REVISE_EFFORT = "high";
    process.env.CV_PIPELINE_REVISE_MAX_TOKENS = "1234";
    process.env.CV_PIPELINE_REVISE_TEMPERATURE = "0.3";
    const inherited = getPipelineConfig();
    assert.deepEqual(inherited.steps.repair, inherited.steps.revise);
    assert.deepEqual(inherited.steps.repair, { models: ["cli/claude/reviser"], effort: "high", maxTokens: 1234, temperature: 0.3 });

    process.env.CV_PIPELINE_REPAIR_MODELS = "anthropic/repairer";
    process.env.CV_PIPELINE_REPAIR_EFFORT = "low";
    process.env.CV_PIPELINE_REPAIR_MAX_TOKENS = "99";
    process.env.CV_PIPELINE_REPAIR_TEMPERATURE = "0";
    const own = getPipelineConfig();
    assert.deepEqual(own.steps.repair, { models: ["anthropic/repairer"], effort: "low", maxTokens: 99, temperature: 0 });
    assert.deepEqual(own.steps.revise, inherited.steps.revise);
  });

  it("reads the share of its target length below which a CV is reported as short: 75 unless set, 0 for never", () => {
    assert.equal(getPipelineConfig().minCvWordsPercent, 75);
    process.env.CV_PIPELINE_MIN_CV_WORDS_PERCENT = "0";
    assert.equal(getPipelineConfig().minCvWordsPercent, 0);
  });

  it("reads the share of its target length that a plan must hold in facts: 150 unless set, 0 for off", () => {
    assert.equal(getPipelineConfig().minPlanWordsPercent, 150);
    process.env.CV_PIPELINE_MIN_PLAN_WORDS_PERCENT = "0";
    assert.equal(getPipelineConfig().minPlanWordsPercent, 0);
  });

  it("reads how many lines one repair may be asked about: 20 unless set, and 0 turns the repair off", () => {
    assert.deepEqual(getPipelineConfig().repair, { maxLines: 20, minOrphans: 4 });
    process.env.CV_PIPELINE_REPAIR_MAX_LINES = "0";
    assert.deepEqual(getPipelineConfig().repair, { maxLines: 0, minOrphans: 4 });
  });

  it("reads how many single-word last lines warrant a repair call of their own: 4 unless set, 0 for never shortening", () => {
    process.env.CV_PIPELINE_REPAIR_MIN_ORPHANS = "0";
    assert.equal(getPipelineConfig().repair.minOrphans, 0);
    process.env.CV_PIPELINE_REPAIR_MIN_ORPHANS = "7";
    assert.equal(getPipelineConfig().repair.minOrphans, 7);
  });

  it("refuses blocking review kinds that are there but blank, and takes the default only when they are absent", () => {
    for (const value of ["", " ", "\t", "   "]) {
      process.env.CV_PIPELINE_BLOCKING_REVIEW_KINDS = value;
      assert.throws(() => getPipelineConfig(), /^Error: CV_PIPELINE_BLOCKING_REVIEW_KINDS /, JSON.stringify(value));
    }
    delete process.env.CV_PIPELINE_BLOCKING_REVIEW_KINDS;
    assert.deepEqual(getPipelineConfig().blockingReviewKinds, ["overclaim", "avoid_list", "mismatch"]);
  });

  it("still reads a blank count or effort as its default", () => {
    process.env.CV_PIPELINE_MAX_TRIMS = " ";
    process.env.CV_PIPELINE_MAX_REVIEW_PROBLEMS = "";
    process.env.CV_PIPELINE_WRITE_EFFORT = " ";
    const config = getPipelineConfig();
    assert.equal(config.maxTrims, 8);
    assert.equal(config.steps.write.effort, undefined);
  });
});
