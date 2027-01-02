import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fillPlan } from "../../app/api/lib/cv-pipeline/fill-plan";
import type { Fact, Pack, PackRole, Plan, RoleKind } from "../../app/api/lib/cv-pipeline/types";

// Invented pack. Every fact holds ten words, so a target in words is easy to count in facts.

const TEN = "one two three four five six seven eight nine ten";

function fact(id: string, scope: string, extra: Partial<Fact> = {}): Fact {
  return { id, scope, text: TEN, kind: "bullet", ...extra };
}

function role(id: string, subroleIds: string[] = []): PackRole {
  return { id, title: `Baker, ${id}`, dates: "2018 - 2021", years: "2018 – 2021", factIds: [], subroles: subroleIds.map((subroleId) => ({ id: subroleId, heading: "Ovens", factIds: [] })) };
}

const FACTS: Fact[] = [
  fact("e0.b0", "role:e0"),
  fact("e0.b1", "role:e0"),
  fact("e0.s0.h", "project:e0.s0", { kind: "heading" }),
  fact("e0.s0.b0", "project:e0.s0"),
  fact("e0.s1.h", "project:e0.s1", { kind: "heading" }),
  fact("e1.b0", "role:e1"),
  fact("e1.b1", "role:e1"),
  fact("e2.b0", "role:e2"),
  fact("e2.b1", "role:e2"),
  fact("e3.b0", "role:e3"),
  fact("p0.b0", "side:p0"),
  fact("d.0", "global", { kind: "doc" }),
];

function pack(facts: Fact[] = FACTS): Pack {
  return {
    name: "Wren Okafor",
    contact: { location: "Lisbon", phone: "555 0100", email: "wren@example.com", links: [] },
    roles: [role("e0", ["e0.s0", "e0.s1"]), role("e1"), role("e2"), role("e3")],
    sideProjects: [{ id: "p0", name: "Tidewatch", factIds: ["p0.b0"] }],
    skills: [],
    education: [],
    certifications: [],
    facts: Object.fromEntries(facts.map((entry) => [entry.id, entry])),
    guides: { voice: "", story: "", avoid: [], privateNames: [] },
    banned: [],
    examples: [],
  };
}

const KIND: RoleKind = {
  id: "bakery", label: "Bakery", describes: "Bakes.", lead: "Baking.", condense: "The rest.", omitSections: [],
  sectionOrder: ["summary", "experience"], maxCvPages: 1, targetCvWords: 100, targetLetterWords: 100,
};

const PLAN: Plan = {
  roleKind: "bakery", company: "", jobTitle: "", headline: "Baker", needs: [{ need: "bread", factIds: ["e0.b0"] }], leadWith: "",
  roles: [
    { roleId: "e0", treatment: "full", subroleIds: ["e0.s0"] },
    { roleId: "e1", treatment: "condensed" },
    { roleId: "e2", treatment: "full" },
    { roleId: "e3", treatment: "line" },
  ],
  sideProjectIds: ["p0"], factIds: ["e0.b0"], leaveOut: [], gaps: [], jdAsksForAiCoding: false, example: { name: null, close: false }, letterAngle: "",
};

const limits = (minPercent: number, maxFacts = 90) => ({ minPercent, maxFacts });
/** The facts added to a plan when its experience needs `percent` words (the target is 100). */
const added = (percent: number, plan: Plan = PLAN, from: Pack = pack(), maxFacts = 90): string[] => {
  const filled = fillPlan(plan, from, KIND, limits(percent, maxFacts));
  assert.deepEqual(filled.factIds.slice(0, plan.factIds.length), plan.factIds, "the planner's own choice stays first and whole");
  return filled.factIds.slice(plan.factIds.length);
};

describe("fillPlan", () => {
  it("adds facts of the full roles in source order until the words are reached, and no more", () => {
    assert.deepEqual(added(30), ["e0.b1", "e0.s0.h"]);
    assert.deepEqual(added(31), ["e0.b1", "e0.s0.h", "e0.s0.b0"]);
    assert.deepEqual(added(60), ["e0.b1", "e0.s0.h", "e0.s0.b0", "e2.b0", "e2.b1"]);
  });

  it("goes on to the condensed roles only when the full ones have run out, and stops when they have too", () => {
    const full = ["e0.b1", "e0.s0.h", "e0.s0.b0", "e2.b0", "e2.b1"];
    assert.deepEqual(added(60), full);
    assert.deepEqual(added(70), [...full, "e1.b0"]);
    assert.deepEqual(added(500), [...full, "e1.b0", "e1.b1"], "never a role at line, a project the plan does not show, a side project or a global fact");
  });

  it("never adds a fact of a role that is left out", () => {
    const roles: Plan["roles"] = [{ roleId: "e0", treatment: "full" }, { roleId: "e1", treatment: "omit" }, { roleId: "e2", treatment: "omit" }, { roleId: "e3", treatment: "omit" }];
    assert.deepEqual(added(500, { ...PLAN, roles }), ["e0.b1"]);
  });

  it("returns the plan as it is when it holds enough words, or when the share is 0", () => {
    assert.equal(fillPlan(PLAN, pack(), KIND, limits(10)), PLAN);
    assert.equal(fillPlan({ ...PLAN, factIds: [] }, pack(), KIND, limits(0)).factIds.length, 0);
  });

  it("counts only planned facts that can print in experience", () => {
    // Forty planned words that cannot: a side project, a global fact, a role at line and a project the plan does not show.
    const plan = { ...PLAN, factIds: ["p0.b0", "d.0", "e3.b0", "e0.s1.h"] };
    assert.deepEqual(added(20, plan), ["e0.b0", "e0.b1"]);
  });

  it("never goes past the fact limit, nor cuts a plan that is at it", () => {
    assert.deepEqual(added(500, PLAN, pack(), 3), ["e0.b1", "e0.s0.h"]);
    assert.deepEqual(added(500, PLAN, pack(), 1), []);
  });

  it("never adds a fact that carries a note, nor another fact of the role or project the note is on", () => {
    const noted = FACTS.map((entry) => (entry.id.startsWith("e0.s0") || entry.id === "e2.b0" || entry.id === "e2.b1" ? { ...entry, note: "only when asked" } : entry));
    const withDocs = pack([...noted, fact("d.2", "project:e0.s0", { kind: "doc" })]);
    assert.deepEqual(added(500, PLAN, withDocs), ["e0.b1", "e1.b0", "e1.b1"]);
    // One the planner chose itself stays, and its words count.
    assert.deepEqual(added(20, { ...PLAN, factIds: ["e2.b0"] }, withDocs), ["e0.b0"]);
  });

  it("never adds from a role or project with fact-file lines, which may correct its other facts", () => {
    const withDocs = pack([...FACTS, fact("d.2", "project:e0.s0", { kind: "doc" }), fact("d.3", "role:e2", { kind: "doc" })]);
    assert.deepEqual(added(500, PLAN, withDocs), ["e0.b1", "e1.b0", "e1.b1"]);
  });

  it("changes nothing but the facts, and not the plan it was given", () => {
    const before = structuredClone(PLAN);
    const filled = fillPlan(PLAN, pack(), KIND, limits(500));
    assert.deepEqual(PLAN, before);
    assert.deepEqual({ ...filled, factIds: [] }, { ...PLAN, factIds: [] });
  });

  it("adds nothing for a role kind that prints no experience", () => {
    assert.equal(fillPlan(PLAN, pack(), { ...KIND, omitSections: ["experience"] }, limits(500)), PLAN);
    assert.equal(fillPlan(PLAN, pack(), { ...KIND, sectionOrder: ["summary"] }, limits(500)), PLAN);
  });
});
