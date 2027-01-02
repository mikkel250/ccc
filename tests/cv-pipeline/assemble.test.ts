import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assembleDocuments, copiedFields, printedDraft } from "../../app/api/lib/cv-pipeline/assemble";
import { buildCvDocx } from "../../app/api/lib/cv-pipeline/cv-docx";
import { docxToText } from "../../app/api/lib/cv-pipeline/docx-text";
import { buildLetterDocx } from "../../app/api/lib/cv-pipeline/letter-docx";
import { closeLetterForms, getLetterForms } from "../../app/api/lib/cv-pipeline/letter-forms";
import { listClaimLines } from "../../app/api/lib/cv-pipeline/prompts";
import { loadRoleKinds } from "../../app/api/lib/cv-pipeline/role-kinds";
import type { Draft, Fact, Pack, Plan, RoleKind } from "../../app/api/lib/cv-pipeline/types";

// Invented person and employers.

function fact(id: string, scope: string, text: string): Fact {
  return { id, scope, text, kind: "bullet" };
}

const FACTS: Fact[] = [
  fact("e0.b0", "role:e0", "Cut invoice export time from about 40 minutes to 6."),
  fact("e0.s0.b0", "project:e0.s0", "Built the routing board."),
  fact("e1.b0", "role:e1", "Answered around 30 customer tickets a day."),
  fact("e2.b0", "role:e2", "Ran the Saturday market stall."),
  fact("p0.b0", "side:p0", "Wrote a tide-table app."),
];

const PACK: Pack = {
  name: "Wren Okafor",
  contact: {
    location: "Lisbon",
    phone: "555 0100",
    email: "wren@example.com",
    links: [{ label: "wren.example.com", url: "https://wren.example.com" }],
  },
  roles: [
    {
      id: "e0",
      title: "Software Engineer, Crumbline",
      dates: "Mar 2021 - Present",
      years: "2021 – Present",
      blurbFactId: "e0.blurb",
      factIds: ["e0.b0"],
      subroles: [{ id: "e0.s0", heading: "Routing board", factIds: ["e0.s0.b0"] }],
    },
    { id: "e1", title: "Support Agent, Pennywhistle", dates: "Jan 2018 - Feb 2021", years: "2018 – 2021", factIds: ["e1.b0"], subroles: [] },
    { id: "e2", title: "Stallholder, Harrow Market", dates: "2015 - 2017", years: "2015 – 2017", factIds: ["e2.b0"], subroles: [] },
  ],
  sideProjects: [{ id: "p0", name: "Tidewatch", linkLabel: "tidewatch.example.com", linkUrl: "https://tidewatch.example.com", factIds: ["p0.b0"] }],
  skills: [{ id: "sk0", category: "Languages", items: ["TypeScript", "SQL"] }],
  education: [
    { id: "ed0", text: "BSc Geography, Harrowgate College" },
    { id: "ed1", text: "Diploma in Cartography, Fenwick Institute" },
  ],
  certifications: [{ id: "c0", text: "First Aid at Work" }],
  facts: Object.fromEntries(FACTS.map((entry) => [entry.id, entry])),
  guides: { voice: "", story: "", avoid: [], privateNames: [] },
  banned: [],
  examples: [],
};

const KIND: RoleKind = {
  id: "software-engineering",
  label: "Software engineering",
  describes: "",
  lead: "",
  condense: "",
  omitSections: [],
  sectionOrder: ["summary", "experience", "projects", "skills", "education", "certifications"],
  maxCvPages: 2,
  targetCvWords: 900,
  targetLetterWords: 350,
};

const PLAN: Plan = {
  roleKind: "software-engineering",
  company: "Fernhollow Freight",
  jobTitle: "Product Engineer",
  headline: "Product Engineer",
  needs: [],
  leadWith: "",
  roles: [
    { roleId: "e0", treatment: "full", subroleIds: ["e0.s0"] },
    { roleId: "e1", treatment: "condensed" },
    { roleId: "e2", treatment: "line", additional: true },
  ],
  sideProjectIds: ["p0"],
  factIds: FACTS.map((entry) => entry.id),
  leaveOut: [],
  gaps: [],
  jdAsksForAiCoding: false,
  example: { name: null, close: false },
  letterAngle: "",
};

function line(text: string, factIds: string[] = ["e0.b0"], priority?: number) {
  return { text, factIds, ...(priority ? { priority } : {}) };
}

function draft(overrides: Partial<Draft["cv"]> = {}, rest: Partial<Draft> = {}): Draft {
  return {
    cv: {
      headline: "Product Engineer",
      summary: line("I build tools for small teams."),
      roles: [
        // Deliberately out of order: the document follows the master CV's order.
        { roleId: "e1", bullets: [line("Answered about 30 tickets a day.", ["e1.b0"], 2)] },
        {
          roleId: "e0",
          blurb: line("Invoicing software for bakeries.", ["e0.blurb"]),
          projects: [{ subroleId: "e0.s0", heading: line("Routing board", ["e0.s0.h"]), tech: line("TypeScript, SQL", ["sk0"]), bullets: [line("Built the board.", ["e0.s0.b0"])] }],
          bullets: [line("Cut export time from about 40 minutes to 6.", ["e0.b0"], 5)],
        },
        { roleId: "e2" },
      ],
      sideProjects: [{ projectId: "p0", bullets: [line("Wrote a tide-table app.", ["p0.b0"])] }],
      skills: [{ category: "Languages", items: ["TypeScript", "SQL"] }],
      educationIds: ["ed1", "ed0"],
      certificationIds: ["c0"],
      ...overrides,
    },
    letter: { greeting: "Dear Fernhollow team,", paragraphs: [line("First paragraph."), line("Second paragraph.")], closing: "Regards," },
    ...rest,
  };
}

describe("assembleDocuments: CV", () => {
  it("takes name, contact, links, titles, years, project names and links, and education from the pack", () => {
    const { cv } = assembleDocuments(draft(), PLAN, PACK, KIND);
    assert.equal(cv.name, "Wren Okafor");
    assert.equal(cv.contactLine, "Lisbon | 555 0100 | wren@example.com");
    assert.deepEqual(cv.links, [{ label: "wren.example.com", url: "https://wren.example.com" }]);
    assert.equal(cv.headline, "Product Engineer");
    assert.equal(cv.summary, "I build tools for small teams.");
    assert.deepEqual(cv.sections, [
      {
        kind: "experience",
        roles: [
          {
            title: "Software Engineer, Crumbline",
            years: "2021 – Present",
            blurb: "Invoicing software for bakeries.",
            projects: [{ heading: "Routing board", tech: "TypeScript, SQL", bullets: ["Built the board."] }],
            bullets: ["Cut export time from about 40 minutes to 6."],
          },
          { title: "Support Agent, Pennywhistle", years: "2018 – 2021", projects: [], bullets: ["Answered about 30 tickets a day."] },
          { title: "Stallholder, Harrow Market", years: "2015 – 2017", projects: [], bullets: [] },
        ],
      },
      { kind: "projects", projects: [{ name: "Tidewatch", linkLabel: "tidewatch.example.com", linkUrl: "https://tidewatch.example.com", bullets: ["Wrote a tide-table app."] }] },
      { kind: "skills", groups: [{ category: "Languages", items: ["TypeScript", "SQL"] }] },
      { kind: "education", lines: ["BSc Geography, Harrowgate College", "Diploma in Cartography, Fenwick Institute"] },
      { kind: "certifications", lines: ["First Aid at Work"] },
    ]);
  });

  it("prints no fact id or priority anywhere", () => {
    const out = JSON.stringify(assembleDocuments(draft(), PLAN, PACK, KIND));
    for (const marker of ["factIds", "priority", "e0.b0", "e0.s0.h", "e0.blurb", "roleId", "subroleId", "projectId"]) {
      assert.ok(!out.includes(marker), marker);
    }
  });

  it("follows the role kind's section order, omitted sections and headings", () => {
    const kind: RoleKind = {
      ...KIND,
      sectionOrder: ["summary", "skills", "experience", "education", "projects", "certifications"],
      omitSections: ["projects", "summary"],
      experienceHeading: "Relevant Experience",
      additionalExperienceHeading: "Additional Experience",
    };
    const { cv, curatedJson } = assembleDocuments(draft(), PLAN, PACK, kind);
    assert.equal(cv.summary, "");
    assert.deepEqual(
      cv.sections.map((section) => (section.kind === "experience" ? `${section.heading}:${section.roles.length}` : section.kind)),
      ["skills", "Relevant Experience:2", "Additional Experience:1", "education", "certifications"]
    );
    assert.deepEqual(curatedJson.summary, []);
    assert.equal(curatedJson.projects, undefined);
  });

  it("keeps one experience section when the kind has no additional heading", () => {
    const { cv } = assembleDocuments(draft(), PLAN, PACK, { ...KIND, experienceHeading: "Work History" });
    const experience = cv.sections.filter((section) => section.kind === "experience");
    assert.equal(experience.length, 1);
    assert.equal(experience[0].kind === "experience" && experience[0].heading, "Work History");
  });

  it("leaves out empty sections, unknown ids, repeated roles and roles the plan omits", () => {
    const plan: Plan = { ...PLAN, roles: [{ roleId: "e0", treatment: "full" }, { roleId: "e1", treatment: "omit" }] };
    const { cv } = assembleDocuments(
      draft({
        roles: [
          { roleId: "e0", bullets: [line("First.")] },
          { roleId: "e0", bullets: [line("Repeated.")] },
          { roleId: "e9", bullets: [line("Unknown role.")] },
          { roleId: "e1", bullets: [line("Omitted by the plan.", ["e1.b0"])] },
        ],
        sideProjects: [{ projectId: "p9", bullets: [line("Unknown project.")] }],
        skills: [{ category: "Tools", items: [" "] }],
        educationIds: ["ed9"],
        certificationIds: [],
      }),
      plan,
      PACK,
      KIND
    );
    assert.deepEqual(cv.sections, [
      { kind: "experience", roles: [{ title: "Software Engineer, Crumbline", years: "2021 – Present", projects: [], bullets: ["First."] }] },
    ]);
  });

  it("drops a project whose id the role does not have, and tidies whitespace in written text", () => {
    const { cv } = assembleDocuments(
      draft({
        summary: line("  I build tools\nfor   small teams. "),
        roles: [
          {
            roleId: "e0",
            projects: [
              { subroleId: "e1.s0", heading: line("Not this role's"), bullets: [line("Nope.")] },
              { subroleId: "e0.s0", heading: line(" Routing board "), bullets: [line("Built\tthe board. "), line("   ")] },
            ],
          },
        ],
      }),
      PLAN,
      PACK,
      KIND
    );
    assert.equal(cv.summary, "I build tools for small teams.");
    const [experience] = cv.sections;
    assert.ok(experience.kind === "experience");
    assert.deepEqual(experience.roles[0].projects, [{ heading: "Routing board", bullets: ["Built the board."] }]);
  });
});

describe("printedDraft", () => {
  const SPLIT: RoleKind = { ...KIND, additionalExperienceHeading: "Additional Experience" };

  function messy(): Draft {
    const source = draft();
    source.cv.roles.push({ roleId: "e9", bullets: [line("UNKNOWN-ROLE")] }, { roleId: "e1", bullets: [line("REPEATED-ROLE")] });
    source.cv.roles[1].projects!.push({ subroleId: "e0.s9", heading: line("UNKNOWN-PROJECT"), bullets: [line("x")] });
    source.cv.sideProjects.unshift({ projectId: "p9", bullets: [line("UNKNOWN-SIDE")] });
    return source;
  }

  it("keeps what prints, in the order it prints: master order, the second experience section last", () => {
    const printed = printedDraft(messy(), PLAN, PACK, SPLIT);
    assert.deepEqual(printed.cv.roles.map((role) => role.roleId), ["e0", "e1", "e2"]);
    assert.deepEqual(printed.cv.roles[0].projects?.map((project) => project.subroleId), ["e0.s0"]);
    assert.deepEqual(printed.cv.sideProjects.map((project) => project.projectId), ["p0"]);
    assert.ok(!JSON.stringify(printed).includes("UNKNOWN") && !JSON.stringify(printed).includes("REPEATED"));

    const plan: Plan = { ...PLAN, roles: [{ roleId: "e0", treatment: "full", subroleIds: ["e0.s0"], additional: true }, { roleId: "e1", treatment: "condensed" }, { roleId: "e2", treatment: "omit" }] };
    assert.deepEqual(printedDraft(messy(), plan, PACK, SPLIT).cv.roles.map((role) => role.roleId), ["e1", "e0"]);
    assert.deepEqual(printedDraft(messy(), plan, PACK, KIND).cv.roles.map((role) => role.roleId), ["e0", "e1"], "no second section: master order");
  });

  it("leaves out the sections the role kind does not print", () => {
    const kind: RoleKind = { ...KIND, omitSections: ["summary", "projects", "skills"] };
    const printed = printedDraft(draft(), PLAN, PACK, kind);
    assert.equal(printed.cv.summary.text, "");
    assert.deepEqual(printed.cv.sideProjects, []);
    assert.deepEqual(printed.cv.skills, []);
    assert.deepEqual(printedDraft(draft(), PLAN, PACK, { ...KIND, omitSections: ["experience"] }).cv.roles, []);
  });

  it("prints exactly what the documents hold", () => {
    for (const kind of [KIND, SPLIT, { ...KIND, omitSections: ["projects"] } satisfies RoleKind]) {
      const source = messy();
      const printed = printedDraft(source, PLAN, PACK, kind);
      assert.deepEqual(assembleDocuments(printed, PLAN, PACK, kind), assembleDocuments(source, PLAN, PACK, kind));
    }
  });

  it("shares its bullet lists with the draft, so a cut made in the view is a cut in the draft", () => {
    const source = draft();
    const printed = printedDraft(source, PLAN, PACK, KIND);
    assert.equal(printed.cv.roles[0].bullets, source.cv.roles[1].bullets);
    assert.equal(printed.cv.roles[0].projects?.[0].bullets, source.cv.roles[1].projects?.[0].bullets);
    assert.equal(printed.cv.sideProjects[0].bullets, source.cv.sideProjects[0].bullets);
  });
});

describe("projects inside a role print in the plan's order", () => {
  const pack = structuredClone(PACK);
  pack.roles[0].subroles = ["e0.s0", "e0.s1", "e0.s2", "e0.s3"].map((id) => ({ id, heading: `Project ${id}`, factIds: [`${id}.b0`] }));
  const project = (id: string) => ({ subroleId: id, heading: line(`Heading ${id}`, [`${id}.b0`]), bullets: [line(`Bullet ${id}`, [`${id}.b0`])] });
  const written = (ids: string[]): Draft => draft({ roles: [{ roleId: "e0", bullets: [line("Role bullet")], projects: ids.map(project) }] });
  const planned = (subroleIds?: string[]): Plan => ({ ...PLAN, roles: [{ roleId: "e0", treatment: "full", ...(subroleIds ? { subroleIds } : {}) }] });
  const headings = (source: Draft, plan: Plan): string[] => {
    const { cv } = assembleDocuments(source, plan, pack, KIND);
    return cv.sections.flatMap((section) => (section.kind === "experience" ? section.roles.flatMap((role) => role.projects.map((entry) => entry.heading)) : []));
  };

  it("puts the plan's best project first, whatever order the writer returned them in", () => {
    const source = written(["e0.s0", "e0.s1", "e0.s2"]);
    const plan = planned(["e0.s2", "e0.s0", "e0.s1"]);
    assert.deepEqual(headings(source, plan), ["Heading e0.s2", "Heading e0.s0", "Heading e0.s1"]);
    assert.deepEqual(assembleDocuments(source, plan, pack, KIND).curatedJson.experience[0].subroles?.map((entry) => entry.heading), ["Heading e0.s2", "Heading e0.s0", "Heading e0.s1"]);
    assert.deepEqual(source.cv.roles[0].projects?.map((entry) => entry.subroleId), ["e0.s0", "e0.s1", "e0.s2"], "the draft itself is not reordered");
  });

  it("keeps projects the plan does not list in the writer's order, after the planned ones", () => {
    assert.deepEqual(headings(written(["e0.s3", "e0.s0", "e0.s1", "e0.s2"]), planned(["e0.s2", "e0.s0"])), ["Heading e0.s2", "Heading e0.s0", "Heading e0.s3", "Heading e0.s1"]);
    assert.deepEqual(headings(written(["e0.s1", "e0.s0"]), planned()), ["Heading e0.s1", "Heading e0.s0"], "no planned order: the writer's");
  });

  it("gives the reviewer and the verifier the lines in the printed order, each under the label of its own project", () => {
    const source = written(["e0.s0", "e0.s1", "e0.s2"]);
    const plan = planned(["e0.s2", "e0.s0", "e0.s1"]);
    const printed = printedDraft(source, plan, pack, KIND);
    assert.deepEqual(printed.cv.roles[0].projects?.map((entry) => entry.subroleId), ["e0.s2", "e0.s0", "e0.s1"]);
    const lines = listClaimLines(printed, pack).filter((entry) => /^cv\.e0\.s\d\./.test(entry.where));
    assert.deepEqual(lines.map((entry) => [entry.where, entry.text]), [
      ["cv.e0.s2.heading", "Heading e0.s2"],
      ["cv.e0.s2.b0", "Bullet e0.s2"],
      ["cv.e0.s0.heading", "Heading e0.s0"],
      ["cv.e0.s0.b0", "Bullet e0.s0"],
      ["cv.e0.s1.heading", "Heading e0.s1"],
      ["cv.e0.s1.b0", "Bullet e0.s1"],
    ]);
    assert.equal(printed.cv.roles[0].projects?.[0].bullets, source.cv.roles[0].projects?.[2].bullets, "the bullet lists are still the draft's own");
    assert.deepEqual(assembleDocuments(printed, plan, pack, KIND), assembleDocuments(source, plan, pack, KIND));
  });
});

describe("assembleDocuments: where each printed string comes from", () => {
  /** Every string in a value, with the path to it. Section `kind` tags are not printed. */
  function strings(value: unknown, path = ""): [string, string][] {
    if (typeof value === "string") return [[path, value]];
    if (Array.isArray(value)) return value.flatMap((entry, i) => strings(entry, `${path}[${i}]`));
    if (value === null || typeof value !== "object") return [];
    return Object.entries(value).flatMap(([key, entry]) => (key === "kind" ? [] : strings(entry, `${path}.${key}`)));
  }

  it("prints only lines the verifier judges, the letter's two closed forms, and fields copied from the pack or the role kind", () => {
    const kind: RoleKind = { ...KIND, experienceHeading: "Relevant Experience", additionalExperienceHeading: "Additional Experience" };
    const source = draft();
    const { cv, letter } = assembleDocuments(source, PLAN, PACK, kind);
    assert.ok(letter);

    const judged = listClaimLines(printedDraft(source, PLAN, PACK, kind), PACK);
    const judgedTexts = new Set(judged.map((entry) => entry.text));
    // A skill group is judged as one line, `Category: item, item`, and printed in its parts.
    const skillParts = new Set(
      source.cv.skills.filter((group) => judgedTexts.has(`${group.category}: ${group.items.join(", ")}`)).flatMap((group) => [group.category, ...group.items])
    );
    // The greeting and the closing are judged by no model: they print only in the closed form.
    const closed = closeLetterForms(source.letter!, { jobDescription: "", company: "Fernhollow" }, getLetterForms());
    assert.deepEqual(closed.replaced, [], "the fixture letter is already in the closed form");
    const closedForms = new Set([closed.letter.greeting, closed.letter.closing]);
    // The copied fields, named one by one: an id, a source date or a fact's text is not among them.
    const fields = copiedFields(PACK, PLAN, kind);
    const copied = new Set([
      fields.name, fields.contact.location, fields.contact.phone, fields.contact.email,
      ...fields.contact.links.flatMap((link) => [link.label, link.url]),
      ...fields.roles.flatMap((role) => [role.title, role.years]),
      ...fields.sideProjects.flatMap((project) => [project.name, project.linkLabel, project.linkUrl]),
      ...fields.education.map((entry) => entry.text),
      ...fields.certifications.map((entry) => entry.text),
      kind.experienceHeading,
      kind.additionalExperienceHeading,
    ]);
    // The contact line is copied parts joined by a separator.
    const copiedParts = (text: string): boolean => text.split(" | ").every((part) => copied.has(part));

    const unaccounted = strings({ cv, letter })
      .filter(([, text]) => text !== "")
      .filter(([, text]) => !judgedTexts.has(text) && !skillParts.has(text) && !closedForms.has(text) && !copied.has(text) && !copiedParts(text))
      .map(([path]) => path);
    assert.deepEqual(unaccounted, [], "a printed field that no step judges and that is not copied");
    // The test reads every kind of section, so none is skipped for being empty.
    assert.deepEqual(cv.sections.map((section) => section.kind), ["experience", "experience", "projects", "skills", "education", "certifications"]);
  });
});

describe("assembleDocuments: links", () => {
  it("gives bare web addresses a scheme and blanks anything that is not a web address", () => {
    const pack: Pack = {
      ...PACK,
      contact: {
        ...PACK.contact,
        links: [
          { label: "wren.example.com/work", url: "wren.example.com/work" },
          { label: "Code", url: "HTTP://code.example.com/wren" },
          { label: "Mail", url: "mailto:wren@example.com" },
          { label: "Odd", url: "javascript:alert(1)" },
          { label: "Spaced", url: "example.com/a b" },
          { label: "No host", url: "https://?" },
          { label: "Bad port", url: "https://example.com:port/x" },
        ],
      },
      sideProjects: [{ id: "p0", name: "Tidewatch", linkLabel: "tidewatch.example.com", linkUrl: "tidewatch.example.com", factIds: ["p0.b0"] }],
    };
    const { cv, letter, curatedJson } = assembleDocuments(draft(), PLAN, pack, KIND);
    const expected = [
      { label: "wren.example.com/work", url: "https://wren.example.com/work" },
      { label: "Code", url: "HTTP://code.example.com/wren" },
      { label: "Mail", url: "" },
      { label: "Odd", url: "" },
      { label: "Spaced", url: "" },
      { label: "No host", url: "" },
      { label: "Bad port", url: "" },
    ];
    assert.deepEqual(cv.links, expected);
    assert.deepEqual(letter?.links, expected);
    const projects = cv.sections.find((section) => section.kind === "projects");
    assert.ok(projects?.kind === "projects");
    assert.equal(projects.projects[0].linkUrl, "https://tidewatch.example.com");
    assert.equal(curatedJson.projects?.[0].linkUrl, "https://tidewatch.example.com");
  });
});

describe("assembleDocuments: letter", () => {
  it("builds the letter with the pack's name and contact, and a plain-text copy", () => {
    const { letter, letterText } = assembleDocuments(draft(), PLAN, PACK, KIND);
    assert.deepEqual(letter, {
      name: "Wren Okafor",
      contactLine: "Lisbon | 555 0100 | wren@example.com",
      links: [{ label: "wren.example.com", url: "https://wren.example.com" }],
      greeting: "Dear Fernhollow team,",
      paragraphs: ["First paragraph.", "Second paragraph."],
      closing: "Regards,",
      signature: "Wren Okafor",
    });
    assert.equal(letterText, "Dear Fernhollow team,\n\nFirst paragraph.\n\nSecond paragraph.\n\nRegards,\nWren Okafor");
  });

  it("has no letter when the draft has none", () => {
    const out = assembleDocuments(draft({}, { letter: undefined }), PLAN, PACK, KIND);
    assert.equal(out.letter, undefined);
    assert.equal(out.letterText, undefined);
  });
});

describe("assembleDocuments: curated JSON", () => {
  it("uses the master CV's field names, with years for dates and no ids", () => {
    const { curatedJson } = assembleDocuments(draft(), PLAN, PACK, KIND);
    assert.deepEqual(curatedJson, {
      name: "Wren Okafor",
      contact: PACK.contact,
      headline: "Product Engineer",
      summary: ["I build tools for small teams."],
      skills: [{ category: "Languages", items: "TypeScript, SQL" }],
      experience: [
        {
          title: "Software Engineer, Crumbline",
          dates: "2021 – Present",
          blurb: "Invoicing software for bakeries.",
          bullets: ["Cut export time from about 40 minutes to 6."],
          subroles: [{ heading: "Routing board", tech: "TypeScript, SQL", bullets: ["Built the board."] }],
        },
        { title: "Support Agent, Pennywhistle", dates: "2018 – 2021", bullets: ["Answered about 30 tickets a day."] },
        { title: "Stallholder, Harrow Market", dates: "2015 – 2017" },
      ],
      projects: [{ name: "Tidewatch", linkLabel: "tidewatch.example.com", linkUrl: "https://tidewatch.example.com", bullets: ["Wrote a tide-table app."] }],
      education: ["BSc Geography, Harrowgate College", "Diploma in Cartography, Fenwick Institute"],
      certifications: ["First Aid at Work"],
    });
  });
});

describe("assembleDocuments: copied fields", () => {
  it("puts support experience first and keeps only configured contact links across all outputs", async () => {
    const kinds = await loadRoleKinds("config/cv/role-kinds");
    const support = kinds.find((kind) => kind.id === "customer-support");
    const engineering = kinds.find((kind) => kind.id === "software-engineering");
    assert.ok(support && engineering);
    const pack = structuredClone(PACK);
    const portfolio = { label: "Engineering portfolio", url: "https://build.example.test" };
    const profile = { label: "LinkedIn", url: "https://profile.example.test" };
    pack.name = "WREN OKAFOR";
    pack.contact.links = [portfolio, profile];
    const plan: Plan = { ...PLAN, roleKind: support.id, roles: PLAN.roles.map((role) => ({ ...role, additional: role.roleId !== "e1" })) };
    const out = assembleDocuments(draft(), plan, pack, support);
    assert.deepEqual(out.cv.sections.filter((section) => section.kind === "experience").map((section) =>
      [section.heading, section.roles.map((role) => role.title)]), [
      ["Relevant Experience", [pack.roles[1].title]],
      ["Additional Experience", [pack.roles[0].title, pack.roles[2].title]],
    ]);
    assert.equal(out.curatedJson.experience[0].title, pack.roles[1].title);
    assert.deepEqual(out.cv.links, [profile]);
    assert.deepEqual(out.letter?.links, [profile]);
    assert.deepEqual(out.curatedJson.contact.links, [profile]);
    assert.doesNotMatch(JSON.stringify(out), /Engineering portfolio|build\.example/);
    assert.ok(out.letter);
    const cv = await docxToText(await buildCvDocx(out.cv));
    const letter = await docxToText(await buildLetterDocx(out.letter));
    assert.match(cv, /^Wren Okafor\n[^]*Relevant Experience\nSupport Agent[^]*Additional Experience\nSoftware Engineer/);
    assert.match(letter, /^Wren Okafor\n[^]*LinkedIn\n[^]*Regards,\nWren Okafor$/);
    assert.doesNotMatch(cv + letter, /Engineering portfolio/);
    assert.deepEqual(assembleDocuments(draft(), PLAN, pack, engineering).cv.links, [portfolio, profile]);
    assert.deepEqual(assembleDocuments(draft(), PLAN, pack, { ...KIND, contactLinkLabels: [] }).cv.links, []);
  });

  it("keeps a contact link whose label is its address when a configured label names the site's host", () => {
    const kind = { ...KIND, contactLinkLabels: ["LinkedIn"] };
    const printed = (links: Pack["contact"]["links"]): string[] => {
      const pack = structuredClone(PACK);
      pack.contact.links = links;
      return assembleDocuments(draft(), PLAN, pack, kind).cv.links.map((link) => link.label);
    };
    const kept = [
      { label: "linkedin.com/in/wren-okafor", url: "https://www.linkedin.com/in/wren-okafor" },
      { label: "Profile", url: "https://LinkedIn.com/in/wren-okafor" },
      { label: "My profile", url: "linkedin.com/in/wren-okafor" },
      { label: "www.linkedin.com/in/wren-okafor", url: "" },
      { label: " linkedin ", url: "https://profile.example.test" },
    ];
    assert.deepEqual(printed(kept), kept.map((link) => link.label));
    const dropped = [
      { label: "Portfolio", url: "https://linkedin.example.com/in/wren" },
      { label: "Portfolio", url: "https://notlinkedin.com/in/wren" },
      { label: "Portfolio", url: "https://example.com/linkedin" },
      { label: "Portfolio", url: "https://example.com/?site=linkedin.com" },
      { label: "Portfolio", url: "https://linkedin.com.example.test/in/wren" },
      { label: "Portfolio", url: "https://user@linkedin.com@example.test/in/wren" },
      { label: "Portfolio", url: "mailto:wren@linkedin.com" },
      { label: "linkedin profile", url: "https://profile.example.test" },
      { label: "notlinkedin.com/in/wren", url: "" },
    ];
    assert.deepEqual(printed(dropped), []);
  });

  it("drops a contact link whose label names the site and whose target goes somewhere else", () => {
    const kind = { ...KIND, contactLinkLabels: ["LinkedIn"] };
    const printed = (link: Pack["contact"]["links"][number]) => {
      const pack = structuredClone(PACK);
      pack.contact.links = [link];
      return assembleDocuments(draft(), PLAN, pack, kind).cv.links;
    };
    // The label reads as an address of the configured site, but the hyperlink is what a reader follows.
    assert.deepEqual(printed({ label: "linkedin.com/in/example", url: "https://notlinkedin.com/x" }), []);
    assert.deepEqual(printed({ label: "www.linkedin.com/in/example", url: "https://profile.example.test/linkedin.com" }), []);
    assert.deepEqual(printed({ label: "linkedin.com/in/example", url: "mailto:wren@profile.example.test" }), [], "a target that is no web address is still a target");
    assert.deepEqual(printed({ label: "linkedin.com/in/example", url: "  " }), [{ label: "linkedin.com/in/example", url: "" }], "no target: the label is the address");
    assert.deepEqual(printed({ label: "LinkedIn", url: "https://profile.example.test/x" }), [{ label: "LinkedIn", url: "https://profile.example.test/x" }], "the exact label still names the link");
  });

  it("displays uppercase names in ordinary case without retitling mixed-case names", () => {
    for (const [source, expected] of [["ÉVA-JANE O’NEIL", "Éva-Jane O’Neil"], ["Wren McLaren de Silva", "Wren McLaren de Silva"]]) {
      const out = assembleDocuments(draft(), PLAN, { ...PACK, name: source }, KIND);
      assert.deepEqual([out.cv.name, out.letter?.name, out.letter?.signature, out.curatedJson.name], Array(4).fill(expected));
      assert.ok(out.letterText?.endsWith(`Regards,\n${expected}`));
    }
  });

  it("normalises copied separators, not draft prose, range dashes or pack facts", () => {
    const pack = structuredClone(PACK);
    pack.education[0].text = "BSc Geography — Harrowgate College — 2011 – 2015";
    pack.certifications[0].text = "First Aid—Fenwick";
    pack.contact.location = "Lisbon — Portugal";
    pack.contact.links[0].label = "Profile — Wren";
    pack.sideProjects[0].name = "Tidewatch—Tide tables";
    pack.sideProjects[0].linkLabel = "Tidewatch — Demo";
    const original = structuredClone(pack);
    const out = assembleDocuments(draft(), PLAN, pack, KIND);
    assert.doesNotMatch(JSON.stringify(out), /—/);
    assert.equal(out.curatedJson.education[0], "BSc Geography, Harrowgate College, 2011 – 2015");
    assert.equal(out.curatedJson.projects?.[0].name, "Tidewatch, Tide tables");
    assert.deepEqual(pack, original);
    assert.equal(assembleDocuments(draft({ summary: line("Written — not copied") }), PLAN, pack, KIND).cv.summary, "Written — not copied");
  });
});
