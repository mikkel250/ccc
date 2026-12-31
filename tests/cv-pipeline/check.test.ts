import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { checkDraft, type CheckContext } from "../../app/api/lib/cv-pipeline/check";
import { loadCheckConfig } from "../../app/api/lib/cv-pipeline/check-config";
import { loadPack } from "../../app/api/lib/cv-pipeline/pack";
import type { Draft, DraftLine, Issue, IssueCode, Pack, Plan, RoleKind } from "../../app/api/lib/cv-pipeline/types";

const JOB = [
  "Fernhollow Freight is hiring a Product Engineer.",
  "You will work with React, PostgreSQL and Terraform on tools for 500 depots.",
  "We ship small changes often.",
].join("\n");
const AI_JOB = `${JOB}\nWe expect AI-assisted development every day, with tools such as Copilot.`;

let pack: Pack;
let plan: Plan;
let ctx: CheckContext;

before(async () => {
  pack = await loadPack(join(process.cwd(), "tests/fixtures/cv-pack"), { extractDocxText: () => "" });
  ctx = { jobDescription: JOB, config: await loadCheckConfig(join(process.cwd(), "config/cv")) };
  plan = {
    roleKind: "product-engineer",
    company: "Fernhollow Freight",
    jobTitle: "Product Engineer",
    headline: "Product Engineer",
    needs: [],
    leadWith: "",
    roles: [
      { roleId: "e0", treatment: "full" },
      { roleId: "e1", treatment: "full" },
      { roleId: "e2", treatment: "condensed" },
    ],
    sideProjectIds: ["p0"],
    // e2.b0's neighbour e1.b2 stays planned; sum0 is left out on purpose.
    factIds: Object.keys(pack.facts).filter((id) => id !== "sum0"),
    leaveOut: [],
    gaps: [],
    jdAsksForAiCoding: false,
    example: { name: null, close: false },
    letterAngle: "",
  };
});

/** A draft with every section filled that must produce no issues. */
function cleanDraft(): Draft {
  return {
    cv: {
      headline: "Product Engineer",
      summary: {
        text: "Product engineer who has rebuilt a carrier portal in React and led a team of three. I like small, steady releases.",
        factIds: ["e0.s1.b0", "e1.b0"],
      },
      roles: [
        {
          roleId: "e0",
          blurb: { text: "Freight software for 40 regional carriers.", factIds: ["e0.blurb"] },
          projects: [
            {
              subroleId: "e0.s0",
              heading: { text: "Lantern: claims triage assistant (proof of concept)", factIds: ["e0.s0.h", "d.lan.5"] },
              tech: { text: "Python, AWS Lambda, S3", factIds: ["d.lan.5", "d.lan.20"] },
              bullets: [
                { text: "Handled an estimated 40% of test claims without a person.", factIds: ["d.lan.6"] },
                { text: "Typical answer time is under 2 seconds.", factIds: ["d.lan.7"] },
              ],
            },
            {
              subroleId: "e0.s1",
              heading: { text: "Harbor: carrier onboarding portal", factIds: ["e0.s1.h"] },
              bullets: [
                { text: "Cut carrier setup at Quillmere from three days to 4 hours.", factIds: ["e0.s1.b0"] },
                { text: "Moved 1.2K records to Postgres with zero downtime.", factIds: ["e0.s1.b1"] },
              ],
            },
          ],
        },
        {
          roleId: "e1",
          bullets: [
            { text: "Led three engineers on a booking service for 85 clinics.", factIds: ["e1.b0"] },
            { text: "Cut page load time by roughly 35% with caching.", factIds: ["e1.b1"] },
            { text: "Saved an estimated $120,000 a year by ending a vendor contract.", factIds: ["e1.b2"] },
          ],
        },
        { roleId: "e2", bullets: [{ text: "Answered 30+ tickets a day.", factIds: ["e2.b0"] }] },
      ],
      sideProjects: [
        { projectId: "p0", bullets: [{ text: "Weather alerts for hikers, built with TypeScript.", factIds: ["p0.b0"] }] },
      ],
      skills: [{ category: "Tools", items: ["React", "Postgres", "AWS", "Python"] }],
      educationIds: ["ed0"],
      certificationIds: ["ct0"],
    },
    letter: {
      greeting: "Dear Fernhollow Freight team,",
      paragraphs: [
        { text: "I am applying for the Product Engineer role at Fernhollow Freight.", factIds: [] },
        {
          text: "At Bramblewick Health I led three engineers on a booking tool for 85 clinics. Your 500 depots need the same care.",
          factIds: ["e1.b0"],
        },
        { text: "I would like to hear what the first months look like.", factIds: [] },
      ],
      closing: "Kind regards,",
    },
    reply: { text: "Thanks for writing. I have built portals in React and Node.js.", factIds: ["e0.s1.b0"] },
  };
}

type LineName = "summary" | "bullet" | "project" | "side" | "letter" | "reply";
const WHERE: Record<LineName, string> = {
  summary: "cv.summary",
  bullet: "cv.e1.b0",
  project: "cv.e0.s1.b0",
  side: "cv.p0.b0",
  letter: "letter.p1",
  reply: "reply",
};

/** The clean draft with one line replaced. */
function draftWith(name: LineName, text: string, factIds: string[]): Draft {
  const draft = cleanDraft();
  const line: DraftLine = { text, factIds };
  if (name === "summary") draft.cv.summary = line;
  if (name === "bullet") draft.cv.roles[1].bullets![0] = line;
  if (name === "project") draft.cv.roles[0].projects![1].bullets[0] = line;
  if (name === "side") draft.cv.sideProjects[0].bullets[0] = line;
  if (name === "letter") draft.letter!.paragraphs[1] = line;
  if (name === "reply") draft.reply = line;
  return draft;
}

function check(draft: Draft, overrides: Partial<CheckContext> = {}, planOverrides: Partial<Plan> = {}): Issue[] {
  return checkDraft(draft, { ...plan, ...planOverrides }, pack, { ...ctx, ...overrides });
}
function codesAt(name: LineName, text: string, factIds: string[], overrides: Partial<CheckContext> = {}): IssueCode[] {
  return check(draftWith(name, text, factIds), overrides)
    .filter((issue) => issue.where === WHERE[name])
    .map((issue) => issue.code);
}

function catches(code: IssueCode, name: LineName, text: string, factIds: string[]): void {
  it(`flags ${name}: ${text}`, () => {
    const codes = codesAt(name, text, factIds);
    assert.ok(codes.includes(code), `expected ${code}, got [${codes}]`);
  });
}
function passes(name: LineName, text: string, factIds: string[]): void {
  it(`allows ${name}: ${text}`, () => assert.deepEqual(codesAt(name, text, factIds), []));
}

describe("checkDraft: clean draft", () => {
  it("returns no issues and does not change its inputs", () => {
    const draft = cleanDraft();
    assert.deepEqual(check(draft), []);
    assert.deepEqual(draft, cleanDraft());
  });
});

describe("checkDraft: fact ids", () => {
  catches("unknown_fact_id", "bullet", "Led the booking service.", ["e1.b99"]);
  catches("unknown_fact_id", "bullet", "Led the booking service.", ["constructor"]);
  // Hidden by the manifest's supersedes list.
  catches("unknown_fact_id", "letter", "I sorted claims.", ["e0.s0.b1"]);
  catches("fact_not_in_plan", "summary", "Product engineer.", ["sum0"]);
  catches("missing_fact_ids", "bullet", "Led the booking service.", []);
  catches("missing_fact_ids", "letter", "I have used Terraform for years.", []);
  catches("missing_fact_ids", "letter", "I have run 500 depots.", []);
  passes("letter", "I would enjoy talking about the work.", []);
});

describe("checkDraft: scope", () => {
  catches("fact_scope_mismatch", "bullet", "Rebuilt the onboarding portal.", ["e0.s1.b0"]);
  catches("fact_scope_mismatch", "project", "Sorts claims with a Python service.", ["d.lan.5"]);
  catches("fact_scope_mismatch", "side", "Led the booking service.", ["e1.b0"]);
  passes("bullet", "Ran a weekly review with designers.", ["d.team-notes.3"]);
  passes("project", "Built software for regional carriers.", ["e0.blurb"]);
  passes("summary", "Led engineers and rebuilt a portal.", ["e1.b0", "e0.s1.b0"]);

  it("does not let a role line cite one of its projects", () => {
    const draft = cleanDraft();
    draft.cv.roles[0].blurb = { text: "Rebuilt the onboarding portal.", factIds: ["e0.s1.b0"] };
    assert.deepEqual(check(draft).map((i) => [i.code, i.where]), [["fact_scope_mismatch", "cv.e0.blurb"]]);
  });
});

describe("checkDraft: numbers and years", () => {
  catches("number_untraced", "bullet", "Raised bookings by 62%.", ["e1.b0"]);
  catches("number_untraced", "bullet", "Doubled bookings.", ["e1.b0"]);
  catches("number_untraced", "bullet", "Led eleven engineers.", ["e1.b0"]);
  catches("number_untraced", "bullet", "Led a team for 85 clinics and 500 depots.", ["e1.b0"]);
  catches("year_untraced", "bullet", "Led the booking service in 2021.", ["e1.b0"]);
  catches("number_untraced", "bullet", "Led more than three engineers.", ["e1.b0"]);
  passes("bullet", "Led 3 engineers for 85 clinics.", ["e1.b0"]);
  passes("bullet", "Was the first to lead the booking service.", ["e1.b0"]);
  passes("letter", "I led engineers and want to serve your 500 depots.", ["e1.b0"]);

  it("names the number and the fact that has it", () => {
    const [issue] = check(draftWith("bullet", "Cut load time by about 35%.", ["e1.b0"]));
    assert.equal(issue.code, "number_untraced");
    assert.match(issue.message, /35%/);
    assert.match(issue.message, /e1\.b1/);
  });

  it("lets the letter, not the CV, take a number from research", () => {
    const research = "Fernhollow opened 77 sites.";
    assert.deepEqual(codesAt("letter", "You opened 77 sites.", ["e1.b0"], { research }), []);
    assert.deepEqual(codesAt("bullet", "Opened 77 sites.", ["e1.b0"], { research }), ["number_untraced"]);
  });
});

describe("checkDraft: terms", () => {
  catches("term_untraced", "bullet", "Ran the booking service on Terraform.", ["e1.b0"]);
  catches("term_untraced", "bullet", "Ran the booking service on terraform.", ["e1.b0"]);
  catches("term_untraced", "bullet", "Terraform scripts for the booking service.", ["e1.b0"]);
  catches("term_untraced", "bullet", "Docker images for the booking service.", ["e1.b0"]);
  catches("term_untraced", "bullet", "Ran the booking service on GraphQL.", ["e1.b0"]);
  catches("term_untraced", "bullet", "Ran the service at Quillmere.", ["e1.b0"]);
  catches("term_untraced", "letter", "At Quillmere I led three engineers.", ["e1.b0"]);
  passes("bullet", "Led three engineers at Bramblewick Health.", ["e1.b0"]);
  passes("project", "Rebuilt the portal in react and NodeJS.", ["e0.s1.b0"]);
  passes("letter", "I led three engineers and would like to learn Terraform.", ["e1.b0"]);

  it("reports a multi-word name once and points at the fact that has it", () => {
    const issues = check(draftWith("letter", "I rebuilt a portal on AWS Lambda.", ["e0.s1.b0"]));
    assert.deepEqual(issues.map((i) => i.code), ["term_untraced"]);
    assert.match(issues[0].message, /"AWS Lambda"/);
    assert.match(issues[0].message, /d\.lan\.20/);
  });

  it("never suggests citing the skills list as proof of use", () => {
    const [issue] = check(draftWith("bullet", "Ran the booking service on PostgreSQL.", ["e1.b0"]));
    assert.equal(issue.code, "term_untraced");
    assert.doesNotMatch(issue.message, /sk1: cite/);
  });

  it("checks the headline against the job, the titles and the planned facts", () => {
    const draft = cleanDraft();
    draft.cv.headline = "Senior Product Engineer, React and Salesforce";
    assert.deepEqual(check(draft).map((i) => [i.code, i.where]), [["term_untraced", "cv.headline"]]);
  });
});

describe("checkDraft: qualifiers", () => {
  catches("qualifier_dropped", "bullet", "Saved $120K a year.", ["e1.b2"]);
  catches("qualifier_dropped", "bullet", "Saved about $120K a year.", ["e1.b2"]);
  catches("qualifier_dropped", "bullet", "Cut load time by 35%.", ["e1.b1"]);
  catches("qualifier_dropped", "letter", "I saved a former employer $120K a year.", ["e1.b2"]);
  passes("bullet", "Saved a projected $120K a year.", ["e1.b2"]);
  passes("bullet", "Cut load time by ~35%.", ["e1.b1"]);

  it("treats a trailing plus and a bound as part of the number", () => {
    const draft = cleanDraft();
    draft.cv.roles[2].bullets![0].text = "Answered 30 tickets a day.";
    assert.deepEqual(check(draft).map((i) => i.code), ["qualifier_dropped"]);
    draft.cv.roles[2].bullets![0].text = "Answered more than 30 tickets a day.";
    assert.deepEqual(check(draft), []);
  });
});

describe("checkDraft: status qualifiers", () => {
  it("flags a project that hides its proof of concept, once", () => {
    const draft = cleanDraft();
    draft.cv.roles[0].projects![0].heading.text = "Lantern: claims triage assistant";
    const issues = check(draft);
    assert.deepEqual(issues.map((i) => [i.code, i.where]), [["status_qualifier_missing", "cv.e0.s0.heading"]]);
    assert.match(issues[0].message, /proof of concept/);
  });

  it("accepts the short form anywhere in the entry", () => {
    const draft = cleanDraft();
    draft.cv.roles[0].projects![0].heading.text = "Lantern: claims triage assistant";
    draft.cv.roles[0].projects![0].bullets[0].text = "POC handled an estimated 40% of test claims.";
    assert.deepEqual(check(draft), []);
  });

  catches("status_qualifier_missing", "letter", "I built a Python service that sorts claims.", ["d.lan.5"]);
  passes("letter", "I built a prototype in Python that sorts claims.", ["d.lan.5"]);
});

describe("checkDraft: absolutes", () => {
  catches("absolute_unsupported", "bullet", "Ran the booking service with zero downtime.", ["e1.b0"]);
  catches("absolute_unsupported", "project", "Moved carriers with zero errors.", ["e0.s1.b1"]);
  catches("absolute_unsupported", "bullet", "Moved 100% of bookings.", ["e1.b0"]);
  catches("absolute_unsupported", "bullet", "Never missed a booking.", ["e1.b0"]);
  catches("absolute_unsupported", "bullet", "Supported all clinics.", ["e1.b0"]);
  catches("absolute_unsupported", "bullet", "Reviewed every booking.", ["e1.b0"]);
  catches("absolute_unsupported", "bullet", "Kept flawless records.", ["e1.b0"]);
  passes("project", "Moved carrier records with zero-downtime steps.", ["e0.s1.b1"]);

  it("reports zero downtime once, not also as an untraced number", () => {
    const codes = codesAt("bullet", "Ran the booking service with zero downtime.", ["e1.b0"]);
    assert.deepEqual(codes, ["absolute_unsupported"]);
  });
});

describe("checkDraft: banned text", () => {
  catches("banned_phrase", "bullet", "Leveraged the booking service.", ["e1.b0"]);
  catches("banned_phrase", "bullet", "Led engineers — and the booking service.", ["e1.b0"]);
  catches("banned_claim", "project", "Portal that replaced the claims team.", ["e0.s1.b0"]);
  catches("banned_claim", "summary", "Acting head of engineering.", ["e1.b0"]);
  catches("client_name", "bullet", "Led the booking service for Vossbridge Mutual.", ["e1.b0"]);
  catches("client_name", "letter", "I led work for vossbridge mutual.", ["e1.b0"]);
  passes("bullet", "Led engineers on the booking service.", ["e1.b0"]);

  it("covers strings that carry no fact ids", () => {
    const draft = cleanDraft();
    draft.letter!.closing = "Passionate regards,";
    draft.cv.skills[0].category = "Vossbridge Mutual tools";
    assert.deepEqual(
      check(draft).map((i) => [i.code, i.where]),
      [["client_name", "cv.skills.0"], ["banned_phrase", "letter.closing"]]
    );
  });
});

describe("checkDraft: conditional topics", () => {
  const text = "I led three engineers and write code with Copilot.";
  it("allows AI coding tools only when both the job and the plan ask for them", () => {
    const draft = draftWith("letter", text, ["e1.b0"]);
    const topics = (issues: Issue[]) => issues.filter((i) => i.code === "conditional_topic").length;
    assert.equal(topics(check(draft)), 1);
    assert.equal(topics(check(draft, {}, { jdAsksForAiCoding: true })), 1);
    assert.equal(topics(check(draft, { jobDescription: AI_JOB })), 1);
    assert.deepEqual(check(draft, { jobDescription: AI_JOB }, { jdAsksForAiCoding: true }), []);
  });
});

describe("checkDraft: first person", () => {
  catches("first_person_in_bullet", "bullet", "Led engineers on my booking service.", ["e1.b0"]);
  catches("first_person_in_bullet", "bullet", "I led the booking service.", ["e1.b0"]);
  catches("first_person_in_bullet", "bullet", "Services I've led.", ["e1.b0"]);
  passes("summary", "I led engineers on a booking service.", ["e1.b0"]);
  passes("bullet", "Tuned i/o in the booking service.", ["e1.b0"]);
});

describe("checkDraft: skills", () => {
  function skillIssues(items: string[], factIds = plan.factIds): string[] {
    const draft = cleanDraft();
    draft.cv.skills = [{ category: "Tools", items }];
    return check(draft, {}, { factIds: [...factIds] }).filter((i) => i.where === "cv.skills.0").map((i) => i.code);
  }
  it("flags a skill found nowhere and one found only in an unplanned fact", () => {
    assert.deepEqual(skillIssues(["Terraform"]), ["skill_untraced"]);
    assert.deepEqual(skillIssues(["server-side caching"], plan.factIds.filter((id) => id !== "e1.b1")), ["skill_untraced"]);
  });
  it("accepts pack skills, their parts and wording from planned facts", () => {
    assert.deepEqual(skillIssues(["AWS (Lambda, S3)", "nodejs", "server-side caching"]), []);
  });
  it("flags a tool smuggled into the category label", () => {
    const draft = cleanDraft();
    draft.cv.skills[0].category = "Terraform and GraphQL";
    assert.deepEqual(check(draft).map((i) => i.code), ["term_untraced", "term_untraced"]);
  });
});

describe("checkDraft: ids and structure", () => {
  function only(change: (draft: Draft) => void, overrides: Partial<CheckContext> = {}): [string, string][] {
    const draft = cleanDraft();
    change(draft);
    return check(draft, overrides).map((i) => [i.code, i.where]);
  }

  it("flags ids that do not resolve, without putting model text in the path", () => {
    assert.deepEqual(only((d) => { d.cv.roles[2].roleId = "Secret Name"; }), [["unknown_role", "cv.roles.2"]]);
    assert.deepEqual(only((d) => { d.cv.roles[0].projects![1].subroleId = "e9.s1"; }), [["unknown_id", "cv.e0.projects.1"]]);
    assert.deepEqual(only((d) => { d.cv.sideProjects[0].projectId = "p9"; }), [["unknown_id", "cv.projects.0"]]);
    assert.deepEqual(only((d) => { d.cv.educationIds = ["ed9"]; }), [["unknown_id", "cv.education.0"]]);
    assert.deepEqual(only((d) => { d.cv.certificationIds = ["ct9"]; }), [["unknown_id", "cv.certifications.0"]]);
  });

  it("flags missing parts", () => {
    assert.deepEqual(only((d) => { d.cv.headline = " "; }), [["structure", "cv.headline"]]);
    assert.deepEqual(only((d) => { d.cv.roles[2].bullets = []; }), [["structure", "cv.e2"]]);
    assert.deepEqual(only((d) => { d.cv.roles[0].projects![1].bullets = []; }), [["structure", "cv.e0.s1"]]);
    assert.deepEqual(only((d) => { d.cv.roles[1].bullets![0].text = ""; }), [["structure", "cv.e1.b0"]]);
    assert.deepEqual(only((d) => { d.cv.roles.push(d.cv.roles[2]); }), [["structure", "cv.e2"]]);
    assert.deepEqual(only((d) => { d.cv.skills = []; }), [["structure", "cv.skills"]]);
    assert.deepEqual(only((d) => { d.letter!.paragraphs = []; }), [["structure", "letter"]]);
  });

  it("allows a role planned as a single line to have no bullets", () => {
    const draft = cleanDraft();
    draft.cv.roles[2].bullets = [];
    const roles: Plan["roles"] = [{ roleId: "e2", treatment: "line" }];
    assert.deepEqual(check(draft, {}, { roles }), []);
  });

  it("does not require a section the role kind omits", () => {
    const roleKind: RoleKind = {
      id: "x", label: "", describes: "", lead: "", condense: "",
      omitSections: ["skills"], sectionOrder: [], maxCvPages: 1, targetCvWords: 1, targetLetterWords: 1,
    };
    assert.deepEqual(only((d) => { d.cv.skills = []; }, { roleKind }), []);
  });
});
