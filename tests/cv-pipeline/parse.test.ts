import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseDraft, parsePlan, parseReview, parseVerify, type PlanContext } from "../../app/api/lib/cv-pipeline/parse";

const CTX: PlanContext = {
  roleKindIds: ["software-engineering", "field-hourly"],
  factIds: new Set(["e0.b0", "e0.b1", "e0.s0.b0", "e1.b0", "p0.b0"]),
  roles: [
    { id: "e0", subroleIds: ["e0.s0"] },
    { id: "e1", subroleIds: [] },
  ],
  sideProjectIds: ["p0"],
  exampleNames: ["alder"],
  maxFacts: 4,
};

function planJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    roleKind: "software-engineering",
    company: " Fernhollow Freight ",
    jobTitle: "Product Engineer",
    headline: "Product Engineer",
    needs: [{ need: "faster exports", factIds: ["e0.b0"] }],
    leadWith: "Exports.",
    roles: [{ roleId: "e0", treatment: "full", subroleIds: ["e0.s0"], reason: "recent" }],
    sideProjectIds: ["p0"],
    factIds: ["e0.b0", "e0.s0.b0"],
    leaveOut: ["old hobby"],
    gaps: ["no Terraform"],
    jdAsksForAiCoding: false,
    example: { name: "alder", close: true },
    letterAngle: "The export story.",
    ...overrides,
  });
}

function plan(overrides: Record<string, unknown> = {}, ctx: PlanContext = CTX) {
  const result = parsePlan(planJson(overrides), ctx);
  assert.ok(result.ok, result.ok ? "" : result.error);
  return result.data;
}

describe("parsePlan", () => {
  it("reads a plan, trims text and lists every unmentioned role as omitted", () => {
    const data = plan();
    assert.equal(data.company, "Fernhollow Freight");
    assert.deepEqual(data.roles, [
      { roleId: "e0", treatment: "full", subroleIds: ["e0.s0"], reason: "recent" },
      { roleId: "e1", treatment: "omit" },
    ]);
    assert.deepEqual(data.example, { name: "alder", close: true });
  });

  it("reads JSON wrapped in a Markdown fence or surrounded by commentary", () => {
    const wrapped = parsePlan(`Here is the plan:\n\`\`\`json\n${planJson()}\n\`\`\`\nDone.`, CTX);
    assert.ok(wrapped.ok);
  });

  it("drops ids that do not exist instead of passing them on", () => {
    const data = plan({
      needs: [{ need: "x", factIds: ["e0.b0", "made.up"] }],
      roles: [
        { roleId: "e0", treatment: "full", subroleIds: ["e0.s0", "e0.s9"] },
        { roleId: "e7", treatment: "full" },
      ],
      sideProjectIds: ["p0", "p9"],
      factIds: ["e0.b0", "nope", "e0.b0"],
    });
    assert.deepEqual(data.needs[0].factIds, ["e0.b0"]);
    assert.deepEqual(data.roles.map((role) => role.roleId), ["e0", "e1"]);
    assert.deepEqual(data.roles[0].subroleIds, ["e0.s0"]);
    assert.deepEqual(data.sideProjectIds, ["p0"]);
    assert.deepEqual(data.factIds, ["e0.b0"]);
  });

  it("adds the evidence named under needs to the usable facts, evidence first when the list is cut", () => {
    const data = plan({
      needs: [{ need: "x", factIds: ["p0.b0"] }],
      factIds: ["e0.b0", "e0.b1", "e0.s0.b0", "e1.b0"],
    });
    assert.equal(data.factIds.length, 4);
    assert.ok(data.factIds.includes("p0.b0"));
  });

  it("keeps a repeated role once, at its first position", () => {
    const data = plan({ roles: [{ roleId: "e1", treatment: "line" }, { roleId: "e0", treatment: "full" }, { roleId: "e1", treatment: "full" }] });
    assert.deepEqual(data.roles.map((role) => `${role.roleId}:${role.treatment}`), ["e1:line", "e0:full"]);
  });

  it("uses the caller's role kind over the model's", () => {
    const forced = parsePlan(planJson({ roleKind: "anything" }), { ...CTX, forcedRoleKind: "field-hourly" });
    assert.ok(forced.ok);
    assert.equal(forced.data.roleKind, "field-hourly");
  });

  it("clears an example name that is not on offer", () => {
    assert.deepEqual(plan({ example: { name: "omitted-one", close: true } }).example, { name: null, close: false });
    assert.deepEqual(plan({ example: null }).example, { name: null, close: false });
  });

  it("refuses a plan it cannot work from, naming the field and no content", () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ roleKind: "astronaut" }, "roleKind"],
      [{ headline: "" }, "headline"],
      [{ roles: "all of them" }, "roles"],
      [{ roles: [{ roleId: "e0", treatment: "huge" }] }, "roles"],
      [{ factIds: ["nope"] }, "factIds"],
      [{ needs: [] }, "needs"],
      [{ jdAsksForAiCoding: "yes" }, "jdAsksForAiCoding"],
    ];
    for (const [overrides, field] of cases) {
      const result = parsePlan(planJson({ company: "SECRET-CO", ...overrides }), CTX);
      assert.ok(!result.ok, field);
      assert.ok(result.error.includes(field), `${field}: ${result.error}`);
      assert.ok(!result.error.includes("SECRET-CO"));
    }
  });

  it("refuses text that is not JSON, without echoing it", () => {
    const result = parsePlan("I cannot help with SECRET-TEXT", CTX);
    assert.ok(!result.ok);
    assert.ok(!result.error.includes("SECRET-TEXT"));
  });

  it("refuses a plan in which every role is omitted", () => {
    const result = parsePlan(planJson({ roles: [{ roleId: "e0", treatment: "omit" }] }), CTX);
    assert.ok(!result.ok);
  });
});

const LINE = { text: " Cut export time ", factIds: ["e0.b0"], priority: 9 };

function draftJson(overrides: Record<string, unknown> = {}, cv: Record<string, unknown> = {}): string {
  return JSON.stringify({
    cv: {
      headline: "Product Engineer",
      summary: { text: "I build tools.", factIds: ["e0.b0"] },
      roles: [
        {
          roleId: "e0",
          blurb: { text: "", factIds: [] },
          bullets: [LINE, { text: "Second", factIds: ["e0.b1"] }],
          projects: [{ subroleId: "e0.s0", heading: { text: "Map", factIds: ["e0.s0.b0"] }, tech: null, bullets: [{ text: "Built it", factIds: ["e0.s0.b0"], priority: 2.6 }] }],
        },
      ],
      sideProjects: [],
      skills: [{ category: "Languages", items: ["TypeScript", " ", "SQL"] }, { category: "Empty", items: [] }],
      educationIds: ["ed0"],
      certificationIds: [],
      ...cv,
    },
    letter: { greeting: "Dear team,", paragraphs: [{ text: "It took 40 minutes.", factIds: ["e0.b0"] }], closing: "Sincerely," },
    ...overrides,
  });
}

describe("parseDraft", () => {
  const want = { wantLetter: true, wantReply: false };

  it("reads a draft, trims text, drops empty optional lines and bounds priorities", () => {
    const result = parseDraft(draftJson(), want);
    assert.ok(result.ok, result.ok ? "" : result.error);
    const role = result.data.cv.roles[0];
    assert.equal(role.blurb, undefined);
    assert.deepEqual(role.bullets?.[0], { text: "Cut export time", factIds: ["e0.b0"], priority: 5 });
    assert.equal(role.bullets?.[1].priority, undefined);
    assert.equal(role.projects?.[0].tech, undefined);
    assert.equal(role.projects?.[0].bullets[0].priority, 3);
    assert.deepEqual(result.data.cv.skills, [{ category: "Languages", items: ["TypeScript", "SQL"] }]);
    assert.equal(result.data.letter?.paragraphs.length, 1);
    assert.equal(result.data.reply, undefined);
  });

  it("treats missing optional lists as empty", () => {
    const result = parseDraft(draftJson({}, { sideProjects: undefined, certificationIds: undefined, roles: [{ roleId: "e1" }] }), want);
    assert.ok(result.ok, result.ok ? "" : result.error);
    assert.deepEqual(result.data.cv.sideProjects, []);
    assert.deepEqual(result.data.cv.certificationIds, []);
    assert.deepEqual(result.data.cv.roles, [{ roleId: "e1" }]);
  });

  it("drops a letter or reply nobody asked for", () => {
    const result = parseDraft(draftJson({ reply: { text: "Attached.", factIds: ["e0.b0"] } }), { wantLetter: false, wantReply: false });
    assert.ok(result.ok);
    assert.equal(result.data.letter, undefined);
    assert.equal(result.data.reply, undefined);
  });

  it("refuses a draft that lacks a wanted letter or reply", () => {
    const noLetter = parseDraft(draftJson({ letter: undefined }), want);
    assert.ok(!noLetter.ok);
    assert.ok(noLetter.error.includes("letter"));
    const noReply = parseDraft(draftJson(), { wantLetter: true, wantReply: true });
    assert.ok(!noReply.ok);
    assert.ok(noReply.error.includes("reply"));
  });

  it("refuses a malformed draft, naming the place and no content", () => {
    const cases: [string, string][] = [
      [draftJson({}, { summary: "SECRET just a string" }), "cv.summary"],
      [draftJson({}, { roles: [{ roleId: "e0", bullets: [{ text: "SECRET", factIds: "e0.b0" }] }] }), "cv.roles[0].bullets[0]"],
      [draftJson({}, { roles: [{ bullets: [] }] }), "cv.roles[0].roleId"],
      [draftJson({}, { roles: [] }), "cv.roles"],
      [draftJson({}, { skills: [{ category: 4, items: ["SECRET"] }] }), "cv.skills[0]"],
      [draftJson({ letter: { greeting: "Hi", paragraphs: [], closing: "Bye" } }), "letter.paragraphs"],
      [JSON.stringify({ letter: {} }), "cv"],
      ["not json SECRET", "JSON"],
    ];
    for (const [text, place] of cases) {
      const result = parseDraft(text, want);
      assert.ok(!result.ok, place);
      assert.ok(result.error.includes(place), `${place}: ${result.error}`);
      assert.ok(!result.error.includes("SECRET"));
    }
  });
});

describe("parseReview", () => {
  it("reads problems, maps an unknown kind to other and keeps at most the limit", () => {
    const text = JSON.stringify({
      problems: [
        { where: "cv.e0.b0", kind: "overclaim", quote: " 40 minutes ", problem: "Hedge missing.", fix: "about 40 minutes" },
        { where: "letter.p0", kind: "tone-police", quote: "x", problem: "y", fix: "" },
        { where: "cv.summary", kind: "generic", quote: "z", problem: "w" },
      ],
    });
    const result = parseReview(text, 2);
    assert.ok(result.ok);
    assert.deepEqual(result.data, [
      { where: "cv.e0.b0", kind: "overclaim", quote: "40 minutes", problem: "Hedge missing.", fix: "about 40 minutes" },
      { where: "letter.p0", kind: "other", quote: "x", problem: "y" },
    ]);
  });

  it("accepts an empty list and a bare array", () => {
    assert.deepEqual(parseReview('{"problems":[]}', 5), { ok: true, data: [] });
    const bare = parseReview('[{"where":"cv.summary","kind":"voice","quote":"q","problem":"p"}]', 5);
    assert.ok(bare.ok);
    assert.equal(bare.data.length, 1);
  });

  it("drops entries that name no problem, and refuses output with no problems list", () => {
    const partial = parseReview('{"problems":[{"where":"cv.summary","kind":"voice","quote":"q"},{"kind":"generic","problem":"vague","quote":""}]}', 5);
    assert.ok(partial.ok);
    assert.deepEqual(partial.data, [{ where: "", kind: "generic", quote: "", problem: "vague" }]);
    assert.ok(!parseReview('{"score":7}', 5).ok);
    assert.ok(!parseReview("Looks great! SECRET", 5).ok);
  });
});

describe("parseVerify", () => {
  const LABELS = ["cv.summary", "cv.e0.b0", "letter.p0"];
  const verdicts = (lines: unknown[]) => JSON.stringify({ lines });

  it("returns the lines judged unsupported, with the words at fault and the reason", () => {
    const result = parseVerify(
      verdicts([
        { where: "cv.summary", supported: true },
        { where: "cv.e0.b0", supported: false, quote: " led the team ", reason: " The fact says he ran a handover. " },
        { where: "letter.p0", supported: true, quote: "ignored", reason: "ignored" },
      ]),
      LABELS
    );
    assert.deepEqual(result, { ok: true, data: [{ where: "cv.e0.b0", quote: "led the team", reason: "The fact says he ran a handover." }] });
  });

  it("accepts a bare list, and an unsupported line with no quote or reason", () => {
    const result = parseVerify(JSON.stringify(LABELS.map((where) => ({ where, supported: where !== "letter.p0" }))), LABELS);
    assert.deepEqual(result, { ok: true, data: [{ where: "letter.p0", quote: "", reason: "" }] });
  });

  it("refuses an answer that leaves a line out, so a skipped line is never taken as supported", () => {
    const result = parseVerify(verdicts([{ where: "cv.summary", supported: true }, { where: "cv.e0.b0", supported: true }]), LABELS);
    assert.ok(!result.ok);
    assert.ok(!parseVerify('{"lines":[]}', LABELS).ok);
    assert.ok(!parseVerify('{"score":9}', LABELS).ok);
    assert.ok(!parseVerify("All lines look fine. SECRET", LABELS).ok);
  });

  it("refuses a verdict that is not true or false", () => {
    for (const supported of ["yes", 1, null, undefined]) {
      const result = parseVerify(verdicts([{ where: "cv.summary", supported }, { where: "cv.e0.b0", supported: true }, { where: "letter.p0", supported: true }]), LABELS);
      assert.ok(!result.ok, String(supported));
    }
  });

  it("ignores labels it did not ask about, and a line is unsupported when any verdict for it says so", () => {
    const result = parseVerify(
      verdicts([
        { where: "cv.summary", supported: true },
        { where: "cv.summary", supported: false, quote: "q", reason: "r" },
        { where: "cv.e0.b0", supported: true },
        { where: "letter.p0", supported: true },
        { where: "cv.e9.b9", supported: false, quote: "x", reason: "y" },
        { where: "cv.e9.b8", supported: "maybe" },
      ]),
      LABELS
    );
    assert.deepEqual(result, { ok: true, data: [{ where: "cv.summary", quote: "q", reason: "r" }] });
  });

  it("is satisfied with nothing when there is nothing to verify", () => {
    assert.deepEqual(parseVerify('{"lines":[]}', []), { ok: true, data: [] });
  });
});
