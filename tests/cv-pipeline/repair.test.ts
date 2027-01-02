import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { listClaimLines, listReplaceableLines, type DraftLineView } from "../../app/api/lib/cv-pipeline/prompts";
import {
  applyReplacements,
  orphanLines,
  recordVerdicts,
  selectRepairLines,
  verdictIssues,
  withoutVerdict,
  type ReplacementRules,
  type Verdicts,
} from "../../app/api/lib/cv-pipeline/repair";
import type { Draft, Fact, Issue, Pack } from "../../app/api/lib/cv-pipeline/types";

// Invented pack and draft.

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
  education: [],
  certifications: [],
  facts: Object.fromEntries(FACTS.map((entry) => [entry.id, entry])),
  guides: { voice: "Short sentences.", story: "A builder.", avoid: [], privateNames: [] },
  banned: [],
  examples: [],
};

function draft(): Draft {
  return {
    cv: {
      headline: "Product Engineer",
      summary: { text: "I build tools for small teams.", factIds: ["e0.b0"] },
      roles: [
        {
          roleId: "e0",
          bullets: [
            { text: "Cut export time to 6 minutes", factIds: ["e0.b0"], priority: 5 },
            { text: "Ran the on-call handover", factIds: ["e0.b1"], priority: 3 },
          ],
        },
        { roleId: "e1", bullets: [{ text: "Answered around 30 tickets a day", factIds: ["e1.b0"] }] },
      ],
      sideProjects: [],
      skills: [{ category: "Languages", items: ["TypeScript", "Kotlin"] }],
      educationIds: [],
      certificationIds: [],
    },
    letter: { greeting: "Dear team,", paragraphs: [{ text: "An export once took 40 minutes.", factIds: ["e0.b0"] }], closing: "Regards," },
  };
}

const SKILLS = [{ where: "cv.skills.0", skills: ["Kotlin"], factIds: ["e1.b0"] }];
const claimLines = (of: Draft, skills = SKILLS): DraftLineView[] => listClaimLines(of, PACK, skills);
const labels = (lines: DraftLineView[]): string[] => lines.map((line) => line.where);

describe("verdicts: what the verify step has passed", () => {
  const verified = (): Verdicts => {
    const verdicts: Verdicts = new Map();
    recordVerdicts(verdicts, claimLines(draft()), undefined, [{ where: "cv.e0.b0", quote: "to 6 minutes", reason: "The fact says about 40." }]);
    return verdicts;
  };

  it("has a verdict on every line of the draft that was verified", () => {
    assert.deepEqual(withoutVerdict(verified(), claimLines(draft())), []);
  });

  it("has none on a line whose text changed, and still has the others", () => {
    const changed = draft();
    changed.cv.roles[0].bullets![1].text = "Ran every on-call handover";
    assert.deepEqual(labels(withoutVerdict(verified(), claimLines(changed))), ["cv.e0.b1"]);
  });

  it("has none on a line that cites other facts, nor on the headline, which is judged against every fact cited", () => {
    const changed = draft();
    changed.cv.roles[0].bullets![1].factIds = ["e0.b0"];
    assert.deepEqual(labels(withoutVerdict(verified(), claimLines(changed))), ["cv.headline", "cv.e0.b1"]);
    const reordered = draft();
    reordered.cv.summary.factIds = ["e0.b0", "e0.b1"];
    assert.deepEqual(labels(withoutVerdict(verified(), claimLines(reordered))), ["cv.summary"], "the same facts cited overall leave the headline's verdict standing");
  });

  it("has none on a skill group whose evidence or unlisted skills changed", () => {
    assert.deepEqual(labels(withoutVerdict(verified(), claimLines(draft(), [{ ...SKILLS[0], factIds: ["e0.b1"] }]))), ["cv.skills.0"]);
    assert.deepEqual(labels(withoutVerdict(verified(), claimLines(draft(), [{ ...SKILLS[0], skills: ["Kotlin", "Swift"] }]))), ["cv.skills.0"]);
    assert.deepEqual(labels(withoutVerdict(verified(), claimLines(draft(), []))), ["cv.skills.0"]);
  });

  it("has none on the same words under another label: another role's title and years stand behind them", () => {
    const moved = draft();
    [moved.cv.roles[0].bullets![0], moved.cv.roles[0].bullets![1]] = [moved.cv.roles[0].bullets![1], moved.cv.roles[0].bullets![0]];
    assert.deepEqual(labels(withoutVerdict(verified(), claimLines(moved))), ["cv.e0.b0", "cv.e0.b1"]);
  });

  it("records an answer about some of the lines for those lines only", () => {
    const verdicts = verified();
    const changed = draft();
    changed.cv.roles[0].bullets![0].text = "Cut export time from about 40 minutes to 6";
    changed.cv.roles[0].bullets![1].text = "Ran every on-call handover";
    recordVerdicts(verdicts, claimLines(changed), new Set(["cv.e0.b0"]), []);
    assert.deepEqual(labels(withoutVerdict(verdicts, claimLines(changed))), ["cv.e0.b1"]);
  });

  it("reports a failed line as unsupported, a passed line not at all, and a line with no verdict as unchecked", () => {
    const verdicts = verified();
    const first: Issue[] = verdictIssues(verdicts, claimLines(draft()));
    assert.deepEqual(first, [
      { code: "claim_unsupported", severity: "error", where: "cv.e0.b0", message: '"to 6 minutes" says more than its evidence. The fact says about 40.' },
    ]);

    const changed = draft();
    changed.cv.roles[0].bullets![0].text = "Cut export time from about 40 minutes to 6";
    const unchecked = verdictIssues(verdicts, claimLines(changed));
    assert.deepEqual(unchecked.map((issue) => `${issue.severity}:${issue.code}@${issue.where}`), ["error:step_failed@cv.e0.b0"]);

    recordVerdicts(verdicts, claimLines(changed), new Set(["cv.e0.b0"]), []);
    assert.deepEqual(verdictIssues(verdicts, claimLines(changed)), []);
    assert.equal(verdictIssues(verdicts, claimLines(draft())).length, 1, "the verdict on the old text still stands for the old text");
  });

  it("says a line is unsupported without a quote when the verifier gave none", () => {
    const verdicts: Verdicts = new Map();
    recordVerdicts(verdicts, claimLines(draft()), undefined, [{ where: "reply", quote: "", reason: "" }, { where: "cv.summary", quote: "", reason: "" }]);
    assert.deepEqual(verdictIssues(verdicts, claimLines(draft())).map((issue) => [issue.where, issue.message]), [["cv.summary", "This line says more than its evidence."]]);
  });
});

/** Every line may be shortened. */
const ANY = (): boolean => true;

describe("selectRepairLines", () => {
  const lines = () => listReplaceableLines(draft(), PACK);

  it("lists the lines at fault in print order, each with every report on it and the facts it may cite", () => {
    const selected = selectRepairLines(
      lines(),
      [
        { where: "letter.p0", report: "[claim_unsupported] C" },
        { where: "cv.e0.b1", report: "[number_untraced] A" },
        { where: "cv.e0.b1", report: "[claim_unsupported] B" },
      ],
      new Map(),
      { maxLines: 20, minOrphans: 4 },
      ANY
    );
    assert.deepEqual(selected, [
      { where: "cv.e0.b1", text: "Ran the on-call handover", factIds: ["e0.b1"], scopes: ["role:e0", "global"], faults: ["[number_untraced] A", "[claim_unsupported] B"] },
      { where: "letter.p0", text: "An export once took 40 minutes.", factIds: ["e0.b0"], faults: ["[claim_unsupported] C"] },
    ]);
  });

  it("leaves out a fault on anything that is not one line of the draft", () => {
    const faults = ["cv.headline", "cv.skills.0", "letter.greeting", "cv.e0", "draft", "layout.cv", "cv.e0.b7"].map((where) => ({ where, report: "R" }));
    assert.deepEqual(selectRepairLines(lines(), faults, new Map(), { maxLines: 20, minOrphans: 4 }, ANY), []);
  });

  it("lists no more lines than the setting allows, the first in print order", () => {
    const faults = ["reply", "letter.p0", "cv.e1.b0", "cv.e0.b0", "cv.summary"].map((where) => ({ where, report: "R" }));
    assert.deepEqual(selectRepairLines(lines(), faults, new Map(), { maxLines: 2, minOrphans: 4 }, ANY).map((line) => line.where), ["cv.summary", "cv.e0.b0"]);
    assert.deepEqual(selectRepairLines(lines(), faults, new Map(), { maxLines: 0, minOrphans: 4 }, ANY), []);
  });

  const ORPHANS = new Map([["cv.summary", "teams."], ["cv.e0.b1", "handover"], ["letter.p0", "minutes."]]);
  const where = (selected: { where: string }[]): string[] => selected.map((line) => line.where);

  it("adds the lines that end in a single word after the lines at fault, each with the word and nothing wrong; a line at fault is sent for its fault alone", () => {
    const selected = selectRepairLines(lines(), [{ where: "cv.e0.b1", report: "R" }, { where: "cv.e1.b0", report: "R" }], ORPHANS, { maxLines: 20, minOrphans: 4 }, ANY);
    assert.deepEqual(where(selected), ["cv.e0.b1", "cv.e1.b0", "cv.summary", "letter.p0"]);
    assert.deepEqual(selected.map((line) => [line.faults, line.orphan]), [[["R"], undefined], [["R"], undefined], [[], "teams."], [[], "minutes."]]);
  });

  it("asks about such lines alone only when there are at least as many as the setting says", () => {
    assert.deepEqual(selectRepairLines(lines(), [], ORPHANS, { maxLines: 20, minOrphans: 4 }, ANY), []);
    assert.deepEqual(where(selectRepairLines(lines(), [], ORPHANS, { maxLines: 20, minOrphans: 3 }, ANY)), ["cv.summary", "cv.e0.b1", "letter.p0"]);
  });

  it("lists and counts only lines that may be shortened, and a line at fault whether it may or not", () => {
    const may = (text: string) => text !== "An export once took 40 minutes." && text !== "Answered around 30 tickets a day";
    assert.deepEqual(where(selectRepairLines(lines(), [], ORPHANS, { maxLines: 20, minOrphans: 2 }, may)), ["cv.summary", "cv.e0.b1"]);
    assert.deepEqual(selectRepairLines(lines(), [], ORPHANS, { maxLines: 20, minOrphans: 3 }, may), []);
    assert.deepEqual(where(selectRepairLines(lines(), [{ where: "cv.e1.b0", report: "R" }], ORPHANS, { maxLines: 20, minOrphans: 4 }, may)), ["cv.e1.b0", "cv.summary", "cv.e0.b1"]);
  });

  it("never lists such a line when the setting is 0, and still lists the lines at fault", () => {
    assert.deepEqual(selectRepairLines(lines(), [], ORPHANS, { maxLines: 20, minOrphans: 0 }, ANY), []);
    assert.deepEqual(where(selectRepairLines(lines(), [{ where: "cv.e1.b0", report: "R" }], ORPHANS, { maxLines: 20, minOrphans: 0 }, ANY)), ["cv.e1.b0"]);
  });

  it("counts both kinds against the most lines one call may hold, the lines at fault first", () => {
    assert.deepEqual(where(selectRepairLines(lines(), [{ where: "letter.p0", report: "R" }], ORPHANS, { maxLines: 2, minOrphans: 1 }, ANY)), ["letter.p0", "cv.summary"]);
  });
});

describe("orphanLines", () => {
  const lines = () => listReplaceableLines(draft(), PACK);
  const orphan = (paragraph: string) => ({ page: 1, text: paragraph.split(" ").pop() ?? "", paragraph });

  it("finds the one line of the document whose text is the paragraph, however its spaces were printed", () => {
    const source = draft();
    source.cv.roles[0].bullets![1].text = "Ran  the first on-call\u00a0handover";
    // A PDF may hold "fi" as one ligature character.
    const found = orphanLines(listReplaceableLines(source, PACK), "cv.", [orphan("Ran the \ufb01rst on-call handover"), orphan("I build tools for small teams.")]);
    assert.deepEqual([...found], [["cv.e0.b1", "handover"], ["cv.summary", "teams."]]);
  });

  it("skips a paragraph that is no line's text, that is only part of one, or that is a line of the other document", () => {
    assert.deepEqual([...orphanLines(lines(), "cv.", [orphan("Some heading text"), orphan("the on-call handover"), orphan("An export once took 40 minutes.")])], []);
    assert.deepEqual([...orphanLines(lines(), "letter.", [orphan("An export once took 40 minutes.")])], [["letter.p0", "minutes."]]);
  });

  it("skips a paragraph that is the text of two lines: which one ends in the word is not known", () => {
    const source = draft();
    source.cv.roles[1].bullets![0].text = "Ran the on-call handover";
    assert.deepEqual([...orphanLines(listReplaceableLines(source, PACK), "cv.", [orphan("Ran the on-call handover")])], []);
  });
});

describe("applyReplacements", () => {
  /** Flags lines by marker. `SECTION-NEEDS` at `cv.e0` fails unless some e0 bullet holds QUALIFIER. */
  function check(candidate: Draft): Issue[] {
    const issues: Issue[] = [];
    const flag = (code: Issue["code"], where: string): void => void issues.push({ code, severity: "error", where, message: "m" });
    for (const entry of listReplaceableLines(candidate, PACK)) {
      if (entry.line.text.includes("INVENTED-42")) flag("number_untraced", entry.where);
      if (entry.line.text.includes("ZERO-DOWNTIME")) flag("absolute_unsupported", entry.where);
      if (entry.line.factIds.includes("e1.b0") && entry.where.startsWith("cv.e0.")) flag("fact_scope_mismatch", entry.where);
    }
    if (!(candidate.cv.roles[0].bullets ?? []).some((bullet) => bullet.text.includes("QUALIFIER"))) flag("qualifier_dropped", "cv.e0");
    return issues;
  }
  const rules = (overrides: Partial<ReplacementRules> = {}): ReplacementRules => ({
    check,
    replaceable: (candidate) => listReplaceableLines(candidate, PACK),
    acceptable: () => true,
    ...overrides,
  });
  const start = (): Draft => {
    const base = draft();
    base.cv.roles[0].bullets![0].text = "QUALIFIER Cut export time with INVENTED-42";
    return base;
  };
  const e0 = (of: Draft): string[] => (of.cv.roles[0].bullets ?? []).map((bullet) => bullet.text);

  it("puts the new text and citations on the line and leaves everything else, the draft passed in included", () => {
    const before = start();
    const snapshot = structuredClone(before);
    const { draft: after, replaced } = applyReplacements(before, [{ where: "cv.e0.b0", text: "QUALIFIER Cut export time", factIds: ["e0.b0", "e0.b1"] }], rules());
    assert.deepEqual(replaced, ["cv.e0.b0"]);
    assert.deepEqual(after.cv.roles[0].bullets![0], { text: "QUALIFIER Cut export time", factIds: ["e0.b0", "e0.b1"], priority: 5 }, "a bullet keeps its priority");
    assert.deepEqual(before, snapshot);
    const expected = structuredClone(snapshot);
    expected.cv.roles[0].bullets![0] = after.cv.roles[0].bullets![0];
    assert.deepEqual(after, expected);
  });

  it("replaces a letter paragraph and the summary as lines", () => {
    const { draft: after, replaced } = applyReplacements(
      start(),
      [
        { where: "letter.p0", text: "A new paragraph.", factIds: ["e0.b1"] },
        { where: "cv.summary", text: "A new summary.", factIds: [] },
      ],
      rules()
    );
    assert.deepEqual(replaced, ["letter.p0", "cv.summary"]);
    assert.deepEqual(after.letter?.paragraphs, [{ text: "A new paragraph.", factIds: ["e0.b1"] }]);
    assert.deepEqual(after.cv.summary, { text: "A new summary.", factIds: [] });
  });

  it("refuses a replacement that gives its line more check errors than it had", () => {
    const { draft: after, replaced } = applyReplacements(start(), [{ where: "cv.e0.b1", text: "Ran it with ZERO-DOWNTIME", factIds: ["e0.b1"] }], rules());
    assert.deepEqual(replaced, []);
    assert.deepEqual(e0(after), e0(start()));
  });

  it("takes a replacement whose line still fails, when it fails no more than before", () => {
    const { replaced } = applyReplacements(start(), [{ where: "cv.e0.b0", text: "QUALIFIER Cut it with ZERO-DOWNTIME", factIds: ["e0.b0"] }], rules());
    assert.deepEqual(replaced, ["cv.e0.b0"]);
  });

  it("refuses a replacement that clears its own line but gives another place an error it did not have", () => {
    // The line loses its untraced number, and with the qualifier gone the role gains an error.
    const { draft: after, replaced } = applyReplacements(start(), [{ where: "cv.e0.b0", text: "Cut export time", factIds: ["e0.b0"] }], rules());
    assert.deepEqual(replaced, []);
    assert.deepEqual(e0(after), e0(start()));
  });

  it("refuses a replacement that cites a fact the line may not cite, as the check has it", () => {
    const { replaced } = applyReplacements(start(), [{ where: "cv.e0.b1", text: "Ran the on-call handover", factIds: ["e1.b0"] }], rules());
    assert.deepEqual(replaced, []);
  });

  it("takes each replacement on its own: one refused does not stop the next", () => {
    const { draft: after, replaced } = applyReplacements(
      start(),
      [
        { where: "cv.e0.b1", text: "Ran it with ZERO-DOWNTIME", factIds: ["e0.b1"] },
        { where: "cv.e0.b0", text: "QUALIFIER Cut export time from about 40 minutes", factIds: ["e0.b0"] },
        { where: "cv.e1.b0", text: "Answered about 30 tickets a day", factIds: ["e1.b0"] },
      ],
      rules()
    );
    assert.deepEqual(replaced, ["cv.e0.b0", "cv.e1.b0"]);
    assert.deepEqual(e0(after), ["QUALIFIER Cut export time from about 40 minutes", "Ran the on-call handover"]);
  });

  it("refuses a replacement when the draft with it could not be printed or breaks a draft's limits", () => {
    const acceptable = (candidate: Draft): boolean => !candidate.cv.roles[0].bullets![1].text.includes("UNPRINTABLE");
    const { replaced } = applyReplacements(start(), [{ where: "cv.e0.b1", text: "UNPRINTABLE", factIds: ["e0.b1"] }], rules({ acceptable }));
    assert.deepEqual(replaced, []);
  });

  it("refuses a replacement with the same words and the same citations: a comma, a capital or a space is no repair", () => {
    for (const text of ["Ran the on-call handover.", "ran the On-Call handover", "Ran the on call, handover", "Ran the on\u2011call handover"]) {
      const { draft: after, replaced } = applyReplacements(start(), [{ where: "cv.e0.b1", text, factIds: ["e0.b1"] }], rules());
      assert.deepEqual(replaced, [], text);
      assert.deepEqual(e0(after), e0(start()), text);
    }
    const reordered = start();
    reordered.cv.roles[0].bullets![1].factIds = ["e0.b1", "e0.b0"];
    assert.deepEqual(applyReplacements(reordered, [{ where: "cv.e0.b1", text: "Ran the on-call handover.", factIds: ["e0.b0", "e0.b1"] }], rules()).replaced, [], "the same facts in another order");
    assert.deepEqual(applyReplacements(start(), [{ where: "cv.e0.b1", text: "Ran the on-call handover.", factIds: ["e0.b0", "e0.b1"] }], rules()).replaced, ["cv.e0.b1"], "the same words on other facts is a repair");
    assert.deepEqual(applyReplacements(start(), [{ where: "cv.e0.b1", text: "Ran an on-call handover", factIds: ["e0.b1"] }], rules()).replaced, ["cv.e0.b1"], "another word is a repair");
  });

  const withText = (text: string): Draft => {
    const base = start();
    base.cv.roles[0].bullets![1].text = text;
    return base;
  };
  const replacedWith = (before: string, text: string): string[] => applyReplacements(withText(before), [{ where: "cv.e0.b1", text, factIds: ["e0.b1"] }], rules()).replaced;

  it("takes a replacement that only adds, drops or changes a sign that changes what the line says", () => {
    const pairs = [
      ["Closed 120 tickets", "Closed 120+ tickets"],
      ["Cut load time by 40%", "Cut load time by ~40%"],
      ["Raised uptake by 40", "Raised uptake by 40%"],
      ["Wrote the parser in C", "Wrote the parser in C++"],
      ["Wrote the parser in C++", "Wrote the parser in C#"],
      ["Handled $12M in orders", "Handled $1.2M in orders"],
      ["Kept the dose under 5 mg", "Kept the dose under .5 mg"],
      ["Handled 12 in orders", "Handled \u20ac12 in orders"],
      ["Kept waits at 5 minutes", "Kept waits at <5 minutes"],
      ["Kept waits at <5 minutes", "Kept waits at >5 minutes"],
    ];
    for (const [before, after] of pairs) {
      assert.deepEqual(replacedWith(before, after), ["cv.e0.b1"], `${before} -> ${after}`);
      assert.deepEqual(replacedWith(after, before), ["cv.e0.b1"], `${after} -> ${before}`);
    }
  });

  it("refuses a replacement that only moves a space or a mark beside a sign or a number", () => {
    for (const after of ["Led work at depot No. 5", "Led work at depot No 5"]) {
      assert.deepEqual(replacedWith("Led work at depot No.5", after), [], after);
      assert.deepEqual(replacedWith(after, "Led work at depot No.5"), [], `${after}, the other way`);
    }
    for (const [before, after] of [
      ["Closed 12,000 tickets", "Closed 12000 tickets"],
      ["Cut load time by ~40%", "Cut load time by ~ 40 %."],
      ["Ran 3 sites in 2024", "Ran 3 sites, in 2024."],
    ]) assert.deepEqual(replacedWith(before, after), [], `${before} -> ${after}`);
  });

  it("refuses a replacement for a line that does not print, and does not count one that changes nothing", () => {
    const printedOnly = (candidate: Draft) => listReplaceableLines(candidate, PACK).filter((entry) => !entry.where.startsWith("cv.e1."));
    const hidden = applyReplacements(start(), [{ where: "cv.e1.b0", text: "New words", factIds: ["e1.b0"] }], rules({ replaceable: printedOnly }));
    assert.deepEqual(hidden.replaced, []);
    const same = applyReplacements(start(), [{ where: "cv.e0.b1", text: "Ran the on-call handover", factIds: ["e0.b1"] }], rules());
    assert.deepEqual(same.replaced, []);
  });
});
