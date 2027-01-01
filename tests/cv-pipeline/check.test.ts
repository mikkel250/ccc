import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assembleDocuments } from "../../app/api/lib/cv-pipeline/assemble";
import { checkDraft, keepsNumbersAndQualifiers, printableStrings, skillsFromFacts, type CheckContext } from "../../app/api/lib/cv-pipeline/check";
import { loadRoleKinds } from "../../app/api/lib/cv-pipeline/role-kinds";
import { loadCheckConfig } from "../../app/api/lib/cv-pipeline/check-config";
import { loadPack, packFromSources } from "../../app/api/lib/cv-pipeline/pack";
import { getParseLimits } from "../../app/api/lib/cv-pipeline/parse";
import type { Draft, DraftLine, Issue, IssueCode, Pack, Plan, RoleKind } from "../../app/api/lib/cv-pipeline/types";
import { cleanFixtureDraft, fixturePlan, FIXTURE_JOB } from "../helpers/cv-fixture-draft";

const JOB = FIXTURE_JOB;
const AI_JOB = `${JOB}\nWe expect AI-assisted development every day, with tools such as Copilot.`;

let pack: Pack;
let plan: Plan;
let ctx: CheckContext;

before(async () => {
  pack = await loadPack(join(process.cwd(), "tests/fixtures/cv-pack"), { extractDocxText: () => "" });
  ctx = { jobDescription: JOB, config: await loadCheckConfig(join(process.cwd(), "config/cv")) };
  plan = fixturePlan(pack);
});

const cleanDraft = cleanFixtureDraft;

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

function check(
  draft: Draft, overrides: Partial<CheckContext> = {}, planOverrides: Partial<Plan> = {}, usePack: Pack = pack
): Issue[] {
  return checkDraft(draft, { ...plan, ...planOverrides }, usePack, { ...ctx, ...overrides });
}
function codesAt(
  name: LineName, text: string, factIds: string[], overrides: Partial<CheckContext> = {}, usePack: Pack = pack
): IssueCode[] {
  return check(draftWith(name, text, factIds), overrides, {}, usePack)
    .filter((issue) => issue.where === WHERE[name])
    .map((issue) => issue.code);
}
/** The fixture pack with one change. */
function packWith(change: (copy: Pack) => void): Pack {
  const copy = structuredClone(pack);
  change(copy);
  return copy;
}
/** The fixture pack with the text of some facts replaced. */
function packWithFacts(texts: Record<string, string>): Pack {
  return packWith((copy) => {
    for (const [id, text] of Object.entries(texts)) copy.facts[id].text = text;
  });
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
  passes("bullet", "Ran a weekly review with designers.", ["d2.3"]);
  passes("project", "Built software for regional carriers.", ["e0.blurb"]);
  passes("summary", "Led engineers and rebuilt a portal.", ["e1.b0", "e0.s1.b0"]);

  it("rejects moving project evidence to a condensed parent role, even for an opaque document id", () => {
    const draft = cleanDraft();
    const role = draft.cv.roles[0];
    const condensed: Plan["roles"] = [{ roleId: "e0", treatment: "condensed", subroleIds: ["e0.s0", "e0.s1"] }];
    assert.deepEqual(check(draft, {}, { roles: condensed }), []);
    role.bullets = [{ text: "Built a proof of concept.", factIds: ["d.lan.5"] }];
    assert.deepEqual(check(draft, {}, { roles: condensed }).map((i) => [i.code, i.where]), [["fact_scope_mismatch", "cv.e0.b0"]]);
  });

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
  // A sentence about the candidate takes its numbers from the cited facts only.
  catches("number_untraced", "letter", "I led engineers and want to serve your 500 depots.", ["e1.b0"]);
  passes("letter", "I led engineers. Your 500 depots need the same care.", ["e1.b0"]);
  catches("number_untraced", "reply", "Thanks for writing. I have run tools for 500 depots.", ["e0.s1.b0"]);
  passes("reply", "Thanks for writing. I have built portals in React. Your 500 depots sound like a good fit.", ["e0.s1.b0"]);

  it("names the number and the fact that has it", () => {
    const [issue] = check(draftWith("bullet", "Cut load time by about 35%.", ["e1.b0"]));
    assert.equal(issue.code, "number_untraced");
    assert.match(issue.message, /35%/);
    assert.match(issue.message, /e1\.b1/);
  });

  it("lets the letter, not the CV, take a number from research", () => {
    const research = "Fernhollow opened 77 sites.";
    assert.deepEqual(codesAt("letter", "You opened 77 sites.", ["e1.b0"], { research }), []);
    assert.deepEqual(codesAt("letter", "I opened 77 sites.", ["e1.b0"], { research }), ["number_untraced"]);
    assert.deepEqual(codesAt("bullet", "Opened 77 sites.", ["e1.b0"], { research }), ["number_untraced"]);
  });

  it("reads a number inside the line's own role or project name as part of the name", () => {
    const named = packWith((copy) => {
      copy.sideProjects[0].name = "Pebblecast 66";
      copy.roles[1].title = "Ward 9 Systems";
    });
    const codes = (name: LineName, text: string, factIds: string[]) => codesAt(name, text, factIds, {}, named);
    // The line's own entry.
    assert.deepEqual(codes("side", "Built Pebblecast 66, weather alerts for hikers, with TypeScript.", ["p0.b0"]), []);
    assert.deepEqual(codes("bullet", "Led three engineers at Ward 9 Systems on a booking service.", ["e1.b0"]), []);
    // The entry of a cited fact, in the letter.
    assert.deepEqual(codes("letter", "I built Pebblecast 66, which sends weather alerts to hikers.", ["p0.b0"]), []);
    assert.deepEqual(codes("letter", "At Ward 9 Systems I led three engineers.", ["e1.b0"]), []);
    // Only inside the whole name, and only a name the line has a right to.
    assert.deepEqual(codes("side", "Built Pebblecast for 66 hikers, with TypeScript.", ["p0.b0"]), ["number_untraced"]);
    assert.deepEqual(codes("bullet", "Led three engineers and 9 systems on a booking service.", ["e1.b0"]), ["number_untraced"]);
    assert.deepEqual(codes("letter", "I built Pebblecast 66, which sends weather alerts to hikers.", ["e1.b0"]).includes("number_untraced"), true);
  });

  // A name that is only a number is not a name a count can hide in.
  for (const name of ["365", "24/7", "1,200", "3.5", "365!"]) {
    const amount = name.replace("!", "");
    const named = () => packWith((copy) => {
      copy.sideProjects[0].name = name;
      copy.roles[1].title = name;
    });
    const places: [string, LineName, string, string[], Partial<CheckContext>][] = [
      ["the line's own side project", "side", `Sent weather alerts to ${amount} hikers, built with TypeScript.`, ["p0.b0"], {}],
      ["the line's own role", "bullet", `Led ${amount} engineers on a booking service.`, ["e1.b0"], {}],
      ["the entry of a fact the letter cites", "letter", `I sent weather alerts to ${amount} hikers.`, ["p0.b0"], {}],
      ["the company applied to", "letter", `I ran ${amount} depots.`, ["e1.b0"], { company: name }],
      ["the role applied for", "reply", `I ran ${amount} depots.`, ["e1.b0"], { role: name }],
    ];
    for (const [what, line, text, factIds, request] of places) {
      it(`does not let a name without a letter excuse a count: ${JSON.stringify(name)} as ${what}`, () => {
        // `24/7` is read as two numbers, so it is reported twice.
        assert.deepEqual([...new Set(codesAt(line, text, factIds, request, named()))], ["number_untraced"], text);
      });
    }

    it(`does not let a name without a letter excuse a count in text that cites nothing: ${JSON.stringify(name)}`, () => {
      assert.deepEqual([...new Set(codesAt("letter", `I have sent ${amount} applications.`, [], { company: name }))], ["missing_fact_ids", "number_untraced"]);
      const draft = cleanDraft();
      draft.letter!.closing = `${amount} thanks,`;
      assert.ok(check(draft, { company: name }).some((i) => i.where === "letter.closing" && i.code === "number_untraced"));
    });
  }

  it("still reads a number inside a name that has a letter as part of the name, in either order", () => {
    for (const name of ["Pebblecast 365", "365 Pebblecast", "No. 365", "Studio 24/7"]) {
      const named = packWith((copy) => {
        copy.sideProjects[0].name = name;
      });
      assert.deepEqual(codesAt("side", `Built ${name}, weather alerts for hikers, with TypeScript.`, ["p0.b0"], {}, named), [], name);
      assert.deepEqual(codesAt("letter", `I would like to join ${name}.`, [], { company: name }), [], name);
      // The number on its own is a count again.
      assert.deepEqual(codesAt("side", "Sent weather alerts to 365 hikers, built with TypeScript.", ["p0.b0"], {}, named), ["number_untraced"], name);
    }
  });

  it("tells the reviser to move the company's detail into its own sentence", () => {
    const [issue] = check(draftWith("letter", "I led engineers and want to serve your 500 depots.", ["e1.b0"]));
    assert.equal(issue.code, "number_untraced");
    assert.match(issue.message, /only the cited facts/);
    assert.match(issue.message, /sentence of its own/);
  });
});

describe("checkDraft: changed metrics", () => {
  // The number is in the fact, but the fact counts something else with it.
  catches("number_untraced", "bullet", "Led 85 engineers.", ["e1.b0"]);
  catches("number_untraced", "bullet", "Led 85 senior engineers on the booking service.", ["e1.b0"]);
  catches("number_untraced", "bullet", "Booking service used by three clinics.", ["e1.b0"]);
  passes("bullet", "Booking service for 85 sites, built with 3 engineers.", ["e1.b0"]);
  passes("bullet", "Three-engineer team; 85 clinics on the booking service.", ["e1.b0"]);
  passes("bullet", "Led a team of three serving 85 community clinics.", ["e1.b0", "e1.blurb"]);

  it("names both nouns when a number is moved to another noun", () => {
    const [issue] = check(draftWith("bullet", "Led 85 engineers.", ["e1.b0"]));
    assert.equal(issue.code, "number_untraced");
    assert.match(issue.message, /e1\.b0/);
    assert.match(issue.message, /engineers/);
  });

  // The noun right after the number is compared first; another shared word does not excuse it.
  catches("number_untraced", "bullet", "Led 85 engineers supporting clinics.", ["e1.b0"]);
  catches("number_untraced", "bullet", "Led 85 operations engineers.", ["e1.b0"]);
  catches("number_untraced", "bullet", "Led a team of 85.", ["e1.b0"]);
  catches("number_untraced", "bullet", "Led a staff of about 85 for the booking service.", ["e1.b0"]);
  catches("number_untraced", "bullet", "Led an 85-person team on the booking service.", ["e1.b0"]);
  passes("bullet", "Led a crew of three on the booking service.", ["e1.b0"]);
  passes("bullet", "Booking service for a group of 85 clinics.", ["e1.b0"]);
  // A share or a multiple needs a word in common with the sentence that states it.
  catches("number_untraced", "bullet", "Increased revenue by about 35%.", ["e1.b1"]);
  catches("number_untraced", "bullet", "Increased yearly revenue by about 35 percent.", ["e1.b1"]);
  passes("bullet", "Cut page load time by roughly 35% with caching.", ["e1.b1"]);
  passes("bullet", "Pages load about 35% faster.", ["e1.b1"]);
  passes("bullet", "Loading takes about 35% less time.", ["e1.b1"]);

  it("looks for the shared word in the sentence that has the number, and ignores hedges", () => {
    const two = packWithFacts({ "e1.b1": "Grew revenue with a new plan. Estimated page load time fell 35%." });
    assert.deepEqual(codesAt("bullet", "Raised revenue an estimated 35%.", ["e1.b1"], {}, two), ["number_untraced"]);
    assert.deepEqual(codesAt("bullet", "Page loads fell an estimated 35%.", ["e1.b1"], {}, two), []);
    const [issue] = check(draftWith("bullet", "Increased revenue by about 35%.", ["e1.b1"]));
    assert.match(issue.message, /e1\.b1/);
    assert.match(issue.message, /35%/);
  });

  it("does not read a count after in as a year", () => {
    const joined = packWithFacts({ "e1.b1": "Joined in 2000." });
    assert.deepEqual(codesAt("bullet", "Rebuilt the portal in 2000 lines.", ["e1.b1"], {}, joined), ["number_untraced"]);
    assert.deepEqual(codesAt("bullet", "Worked on bookings from the start in 2000.", ["e1.b1"], {}, joined), []);
  });

  // The amount belongs to its period.
  catches("number_untraced", "bullet", "Saved an estimated $120K a month.", ["e1.b2"]);
  catches("number_untraced", "bullet", "Saved an estimated $120K a quarter.", ["e1.b2"]);
  catches("number_untraced", "bullet", "Saved an estimated $120K/mo by retiring a vendor contract.", ["e1.b2"]);
  catches("number_untraced", "bullet", "Saved an estimated $120K in vendor costs every week.", ["e1.b2"]);
  catches("number_untraced", "bullet", "Estimated monthly savings: $120K.", ["e1.b2"]);
  catches("number_untraced", "bullet", "Monthly savings of an estimated $120K.", ["e1.b2"]);
  catches("number_untraced", "bullet", "Cut monthly spend by an estimated $120K.", ["e1.b2"]);
  passes("bullet", "Saved an estimated $120K by retiring a vendor contract.", ["e1.b2"]);
  passes("bullet", "Annual savings of an estimated $120K from a retired vendor contract.", ["e1.b2"]);
  passes("bullet", "Saved an estimated $120K in vendor costs each year.", ["e1.b2"]);

  it("says which period the fact gives", () => {
    const [issue] = check(draftWith("bullet", "Saved an estimated $120K a month.", ["e1.b2"]));
    assert.match(issue.message, /\$120K a month/);
    assert.match(issue.message, /e1\.b2 has "\$120K a year"/);
  });

  // A multiplier is not a count.
  catches("number_untraced", "bullet", "Made bookings 3 x faster.", ["e1.b0"]);
  catches("number_untraced", "bullet", "Made bookings 3× faster.", ["e1.b0"]);
  it("accepts a multiplier in any spelling when the fact has one, and never as a count", () => {
    const faster = packWithFacts({ "e1.b1": "Made search 3x faster with server-side caching." });
    for (const text of ["Made search 3 x faster.", "Made search 3 × faster.", "Made search three times faster.", "Tripled search speed."]) {
      assert.deepEqual(codesAt("bullet", text, ["e1.b1"], {}, faster), [], text);
    }
    assert.deepEqual(codesAt("bullet", "Led 3 engineers on search.", ["e1.b1"], {}, faster), ["number_untraced"]);
  });

  // Percent and percentage points are different claims.
  catches("number_untraced", "bullet", "Cut load time by about 35 percentage points.", ["e1.b1"]);
  catches("number_untraced", "bullet", "Cut load time by about 35 points.", ["e1.b1"]);
  catches("number_untraced", "bullet", "Cut load time by about 35 pp.", ["e1.b1"]);
  passes("bullet", "Cut load time by about 35 percent.", ["e1.b1"]);
  passes("bullet", "Cut load time by roughly 35 per cent with caching.", ["e1.b1"]);
});

describe("checkDraft: closed character set", () => {
  const structureAt = (text: string, factIds: string[], usePack: Pack = pack) =>
    check(draftWith("bullet", text, factIds), {}, {}, usePack).filter((i) => i.where === "cv.e1.b0" && i.code === "structure");

  // Digits of other scripts, circled digits and superscripts are refused as characters, whatever number they spell.
  catches("structure", "bullet", "Raised bookings by ٦٢%.", ["e1.b0"]);
  catches("structure", "bullet", "Raised bookings by ６２%.", ["e1.b0"]);
  catches("structure", "bullet", "Led ٨٥ engineers.", ["e1.b0"]);
  catches("structure", "bullet", "Led ٣ engineers for ８５ clinics.", ["e1.b0"]);
  catches("structure", "bullet", "Served 85² clinics.", ["e1.b0"]);
  catches("structure", "bullet", "Ran phase Ⅳ of the booking service.", ["e1.b0"]);
  catches("structure", "bullet", "Served ⑧⑤ clinics with ⅕ of the staff.", ["e1.b0"]);
  // The numbers they fold to are still traced.
  catches("number_untraced", "bullet", "Raised bookings by ٦٢%.", ["e1.b0"]);
  catches("number_untraced", "bullet", "Raised bookings by ６２%.", ["e1.b0"]);
  catches("number_untraced", "bullet", "Led ٨٥ engineers.", ["e1.b0"]);
  catches("number_untraced", "bullet", "Served 85² clinics.", ["e1.b0"]);
  // Look-alikes, invisible characters, odd spaces and line breaks.
  catches("structure", "bullet", "Led the booking service for Vоssbridge.", ["e1.b0"]);
  catches("structure", "bullet", "Led the booking​ service.", ["e1.b0"]);
  catches("structure", "bullet", "Led 3 engineers for 85 clinics.", ["e1.b0"]);
  catches("structure", "bullet", "Led the booking service.\nLed engineers.", ["e1.b0"]);
  catches("structure", "letter", "I led the booking service ǃ with three engineers.", ["e1.b0"]);
  passes("bullet", "Led 3 engineers for 85 clinics.", ["e1.b0"]);
  passes("letter", "I led “three” engineers… it’s a café booking service – 85 clinics.", ["e1.b0"]);

  it("catches a client name split by an invisible character, both as a character and as a name", () => {
    const issues = check(draftWith("bullet", "Led the booking service for voss͏bridge mutual.", ["e1.b0"]));
    const codes = issues.filter((i) => i.where === "cv.e1.b0").map((i) => i.code);
    assert.ok(codes.includes("structure") && codes.includes("client_name"), `${codes}`);
  });

  it("names the code point and the place, never the text", () => {
    const [issue] = structureAt("Led the booking​ service for Vоssbridge.", ["e1.b0"]);
    assert.match(issue.message, /U\+200B/);
    assert.match(issue.message, /U\+043E/);
    assert.match(issue.message, /cv\.e1\.b0/);
    assert.doesNotMatch(issue.message, /booking|ssbridge|о/);
    assert.equal(issue.severity, "error");
  });

  it("covers fields without fact ids and fields copied from the pack", () => {
    const draft = cleanDraft();
    draft.letter!.closing = "Kind regards,";
    draft.cv.skills[0].category = "Tоols";
    const odd = packWith((p) => { p.roles[1].location = "Eastmere → Remote"; });
    assert.deepEqual(
      check(draft, {}, {}, odd).filter((i) => i.code === "structure").map((i) => i.where).sort(),
      ["cv.e1.location", "cv.skills.0", "letter.closing"]
    );
  });

  it("reads a source in its plain form, so circled digits keep their order", () => {
    const circled = packWithFacts({ "e1.b0": "Served ⑧⑤ clinics." });
    assert.deepEqual(codesAt("bullet", "Served 85 clinics.", ["e1.b0"], {}, circled), []);
    assert.deepEqual(codesAt("bullet", "Served 58 clinics.", ["e1.b0"], {}, circled), ["number_untraced"]);
    assert.ok(codesAt("bullet", "Served ⑤⑧ clinics.", ["e1.b0"], {}, circled).includes("structure"));
    const split = packWithFacts({ "e1.b0": "Led three engi͏neers on Terra​form." });
    assert.deepEqual(codesAt("bullet", "Led three engineers on Terraform.", ["e1.b0"], {}, split), []);
  });

  it("reports a cited fact that still has an unreadable character, at the citing line", () => {
    for (const text of ["Served 85 сlinics.", "Served 85² clinics.", "Went from 3 days → 4 hours."]) {
      const odd = packWithFacts({ "e1.b0": text });
      const [issue] = structureAt("Ran the booking service.", ["e1.b0"], odd);
      assert.match(issue?.message ?? "", /e1\.b0.*U\+(?:0441|00B2|2192)/, text);
    }
    const area = packWithFacts({ "e1.b0": "Mapped 85 clinics across 40 km² with three engineers." });
    assert.deepEqual(codesAt("bullet", "Mapped 85 clinics across 40 km2.", ["e1.b0"], {}, area), []);
  });

  it("does not let a trademark sign hide a name", () => {
    assert.ok(codesAt("bullet", "Ran bookings for Vossbridge™ Mutual.", ["e1.b0"]).includes("client_name"));
    assert.ok(codesAt("bullet", "Ran bookings on Terraform™.", ["e1.b0"]).includes("term_untraced"));
    assert.ok(codesAt("bullet", "Served ¥85 clinics.", ["e1.b0"]).includes("number_untraced"));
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
  // A sentence about the candidate takes its names from the cited facts only.
  catches("term_untraced", "letter", "I led three engineers and would like to learn Terraform.", ["e1.b0"]);
  passes("letter", "I led three engineers. Terraform is part of your stack.", ["e1.b0"]);
  catches("term_untraced", "reply", "Thanks for writing. I have built portals in React and Terraform.", ["e0.s1.b0"]);
  // Known tools need a source in lower case and at the start of a line too.
  catches("term_untraced", "bullet", "Ran the booking service on kafka.", ["e1.b0"]);
  catches("term_untraced", "bullet", "docker images for the booking service.", ["e1.b0"]);
  catches("term_untraced", "bullet", "Kept zendesk queues short for the booking service.", ["e1.b0"]);
  passes("side", "Weather alerts for hikers, built with typescript and docker.", ["p0.b0"]);
  // A hyphen inside a tool or job-description name does not hide it.
  catches("term_untraced", "bullet", "Ran the service on terra-form.", ["e1.b0"]);
  catches("term_untraced", "bullet", "Ran the service on Terra-Form scripts.", ["e1.b0"]);
  catches("term_untraced", "bullet", "Ran the service on ku-ber-netes.", ["e1.b0"]);
  passes("side", "Weather alerts for hikers, built with type-script.", ["p0.b0"]);
  passes("project", "Rebuilt the portal in Node-js and re-act.", ["e0.s1.b0"]);
  passes("bullet", "Led a well-run, three-engineer team on a front-end for bookings.", ["e1.b0"]);
  it("joins hyphens for names only the job description has", () => {
    const jobDescription = `${JOB}\nWe use Quillboard daily.`;
    assert.deepEqual(codesAt("bullet", "Ran bookings on quill-board.", ["e1.b0"], { jobDescription }), ["term_untraced"]);
  });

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

  it("checks the headline against the role, the titles, the skills and the planned facts", () => {
    const draft = cleanDraft();
    draft.cv.headline = "Senior Product Engineer, React and Salesforce";
    assert.deepEqual(check(draft).map((i) => [i.code, i.where]), [["term_untraced", "cv.headline"]]);
  });

  it("does not let the headline take a tool or a number from the job description", () => {
    const headline = (text: string, overrides: Partial<CheckContext> = {}, planOverrides: Partial<Plan> = {}) => {
      const draft = cleanDraft();
      draft.cv.headline = text;
      return check(draft, overrides, planOverrides).filter((i) => i.where === "cv.headline").map((i) => [i.code, i.where]);
    };
    assert.deepEqual(headline("Product Engineer, Terraform"), [["term_untraced", "cv.headline"]]);
    assert.deepEqual(headline("Product Engineer for 500 depots"), [["number_untraced", "cv.headline"]]);
    assert.deepEqual(headline("Product Engineer, React and PostgreSQL"), []);
    assert.deepEqual(headline("Senior Product Engineer, Harbor and Lantern"), []);
    // A title is a source only while the plan keeps its role.
    const roles: Plan["roles"] = [{ roleId: "e0", treatment: "omit" }, { roleId: "e1", treatment: "full" }];
    assert.deepEqual(headline("Senior Product Engineer", {}, { roles }), [["term_untraced", "cv.headline"]]);
    // The role title the request gave is a source; one only the plan gives is not.
    assert.deepEqual(headline("Depot Systems Lead", {}, { jobTitle: "Depot Systems Lead" }), [["term_untraced", "cv.headline"]]);
    assert.deepEqual(headline("Depot Systems Lead", { role: "Depot Systems Lead" }), []);
  });
});

describe("checkDraft: where support may come from", () => {
  it("does not let the job description support a statement about the candidate", () => {
    const codes = codesAt("letter", "I ran 500 depots using Terraform.", ["e1.b0"]);
    assert.deepEqual([...new Set(codes)].sort(), ["number_untraced", "term_untraced"]);
    assert.deepEqual(codesAt("letter", "I led three engineers. You run 500 depots using Terraform.", ["e1.b0"]), []);
  });

  it("reads a letter sentence as the candidate's unless it addresses or names the company", () => {
    const untraced = ["number_untraced", "term_untraced"];
    const codes = (text: string, overrides: Partial<CheckContext> = {}) =>
      [...new Set(codesAt("letter", text, ["e1.b0"], overrides))].sort();
    assert.deepEqual(codes("I led three engineers. Also ran 500 depots using Terraform."), untraced);
    assert.deepEqual(codes("I led three engineers. Scaling 500 depots on Terraform came next."), untraced);
    // "We" in a letter is the candidate's team, not the company.
    assert.deepEqual(codes("I led three engineers. We ran 500 depots using Terraform."), untraced);
    assert.deepEqual(codes("I led three engineers. Your team runs 500 depots using Terraform."), []);
    // The company's name does the same as "you": the request's company, or the plan's when the job has it.
    assert.deepEqual(codes("I led three engineers. Fernhollow Freight runs 500 depots using Terraform."), []);
    const other = "I led three engineers. Zephyrine Labs runs 500 depots using Terraform.";
    assert.deepEqual(codes(other, { company: "Zephyrine Labs" }), []);
    assert.deepEqual(codes(other), untraced);
    // Naming the company does not free a sentence that is also about the candidate.
    assert.deepEqual(codes("At Fernhollow Freight I ran 500 depots using Terraform.", { company: "Fernhollow Freight" }), untraced);
  });

  it("reads a sentence with we, us or our as the candidate's, even when it says you", () => {
    const untraced = ["number_untraced", "term_untraced"];
    const codes = (text: string) => [...new Set(codesAt("letter", text, ["e1.b0"], { jobDescription: `${JOB}\nDepots across the US.` }))].sort();
    for (const text of [
      "Like you, we ran 500 depots using Terraform.",
      "Like yours, our team ran 500 depots using Terraform.",
      "As with you, we've run 500 depots using Terraform.",
      "Like you, 500 depots on Terraform were run by us.",
      "Your 500 depots on Terraform are like ours.",
      "You know 500 depots on Terraform, which we'd run ourselves.",
    ]) {
      assert.deepEqual(codes(text), untraced, text);
    }
    // The country is not a pronoun.
    assert.deepEqual(codes("I led three engineers. You run 500 depots across the US on Terraform."), []);
  });

  it("matches the company's name as whole words, as it is written", () => {
    const codes = (text: string, company: string) => [...new Set(codesAt("letter", text, ["e1.b0"], { company }))].sort();
    const untraced = ["number_untraced", "term_untraced"];
    assert.deepEqual(codes("Ran 500 depots with Terraform.", "IT"), untraced);
    assert.deepEqual(codes("Ran 500 depots with Terraform and kept it running.", "IT"), untraced);
    assert.deepEqual(codes("It took 500 depots and Terraform.", "IT"), untraced);
    assert.deepEqual(codes("Kept 500 depots on target with Terraform.", "Target"), untraced);
    assert.deepEqual(codes("At Target, 500 depots run on Terraform.", "Target"), []);
    assert.deepEqual(codes("The 500 depots of IT run on Terraform.", "IT"), []);
    assert.deepEqual(codes("The 500 depots of Zephyrine-Labs run on Terraform.", "zephyrine labs"), []);
    assert.deepEqual(codes("The 500 depots of eParcel run on Terraform.", "eParcel"), []);
  });

  it("requires the requested tool signs in a headline or letter", () => {
    for (const [role, other] of [["C++ Engineer", "C# Engineer"], ["C# Developer", "C++ Developer"], ["C Engineer", "C++ Engineer"]]) {
      const draft = cleanDraft();
      draft.cv.headline = other;
      assert.ok(check(draft, { role }).some((i) => i.where === "cv.headline" && i.code === "term_untraced"), other);
      assert.ok(codesAt("letter", `I am applying for the ${other} role.`, [], { role }).includes("term_untraced"));
      draft.cv.headline = role;
      assert.deepEqual(check(draft, { role }), []);
    }
  });

  it("does not exempt a number word used as a quantity or a larger amount containing a name", () => {
    const request = { company: "Nine" };
    for (const amount of ["nine million", "Nine million", "nine"]) {
      const text = `I managed ${amount} accounts.`;
      assert.deepEqual(codesAt("letter", text, [], request), ["missing_fact_ids", "number_untraced"], text);
      assert.deepEqual(codesAt("reply", text, ["e1.b0"], request), ["number_untraced"], text);
    }
    assert.deepEqual(codesAt("letter", "I am applying to Nine.", [], request), []);
    const draft = cleanDraft();
    draft.letter!.closing = "Nine million thanks,";
    assert.ok(check(draft, request).some((i) => i.where === "letter.closing" && i.code === "number_untraced"));
  });

  it("exempts the company and role of the request only where the full name stands", () => {
    const role = "Terraform Engineer";
    assert.deepEqual(codesAt("letter", "I used Terraform.", ["e1.b0"], { role }), ["term_untraced"]);
    assert.deepEqual(codesAt("letter", "I am applying for the Terraform Engineer role.", [], { role }), []);
    assert.deepEqual(codesAt("letter", "I am applying for the Terraform Engineer role and used Terraform.", ["e1.b0"], { role }), ["term_untraced"]);
    assert.deepEqual(codesAt("letter", "I used Kafka at work.", ["e1.b0"], { company: "Kafka Freight" }), ["term_untraced"]);
    assert.deepEqual(codesAt("letter", "I would like to join Kafka Freight.", [], { company: "Kafka Freight" }), []);
    // A number in the name goes with the name.
    assert.deepEqual(codesAt("letter", "I would like to join Depot 54.", [], { company: "Depot 54" }), []);
    assert.deepEqual(codesAt("letter", "I ran 54 depots.", ["e1.b0"], { company: "Depot 54" }), ["number_untraced"]);
    const headline = (text: string) => {
      const draft = cleanDraft();
      draft.cv.headline = text;
      return check(draft, { role }).map((i) => [i.code, i.where]);
    };
    assert.deepEqual(headline("Terraform Engineer"), []);
    assert.deepEqual(headline("Product Engineer, Terraform"), [["term_untraced", "cv.headline"]]);
  });

  // The skills list proves the skill, not that it was used in this job.
  catches("term_untraced", "bullet", "Ran bookings on Docker.", ["sk1"]);
  catches("term_untraced", "bullet", "Ran bookings on Docker for 85 clinics.", ["e1.b0", "sk1"]);
  catches("term_untraced", "side", "Weather alerts for hikers, deployed to AWS.", ["p0.b0", "sk1"]);
  passes("summary", "Product engineer who works with Docker and React.", ["sk1"]);
  passes("letter", "I have worked with Docker and PostgreSQL.", ["sk1"]);
  passes("side", "Weather alerts for hikers, packaged with Docker.", ["p0.b0"]);

  it("applies the same rule to a project's technology line and heading", () => {
    const draft = cleanDraft();
    draft.cv.roles[0].projects![1].tech = { text: "React, Node.js, Docker", factIds: ["e0.s1.b0", "sk1"] };
    assert.deepEqual(check(draft).map((i) => [i.code, i.where]), [["term_untraced", "cv.e0.s1.tech"]]);
    draft.cv.roles[0].projects![1].tech = { text: "React, Node.js", factIds: ["e0.s1.b0", "sk1"] };
    assert.deepEqual(check(draft), []);
  });

  it("says the skills list is not proof of use", () => {
    const [issue] = check(draftWith("bullet", "Ran bookings on SQL.", ["sk0"]));
    assert.equal(issue.code, "term_untraced");
    assert.match(issue.message, /skills list/);
  });

  it("takes the company and role from the request or the job description, not from the plan", () => {
    const draft = cleanDraft();
    draft.letter!.greeting = "Dear Zephyrine Labs team,";
    draft.letter!.paragraphs[0] = { text: "I am applying for the Depot Systems Lead role at Zephyrine Labs.", factIds: [] };
    const planned = { company: "Zephyrine Labs", jobTitle: "Depot Systems Lead" };
    const issues = check(draft, {}, planned);
    assert.deepEqual([...new Set(issues.map((i) => `${i.code}@${i.where}`))].sort(), [
      "missing_fact_ids@letter.p0", "term_untraced@letter.greeting", "term_untraced@letter.p0",
    ]);
    assert.deepEqual(check(draft, { company: "Zephyrine Labs", role: "Depot Systems Lead" }, planned), []);
  });

  it("needs no fact for a paragraph that only restates the job", () => {
    assert.deepEqual(codesAt("letter", "Your 500 depots run on Terraform and React.", []), []);
    assert.deepEqual(codesAt("letter", "Your 900 depots run on Kubernetes.", []).sort(), [
      "missing_fact_ids", "number_untraced", "term_untraced",
    ]);
  });
});

describe("checkDraft: qualifiers", () => {
  catches("qualifier_dropped", "bullet", "Saved $120K a year.", ["e1.b2"]);
  catches("qualifier_dropped", "bullet", "Saved about $120K a year.", ["e1.b2"]);
  catches("qualifier_dropped", "bullet", "Cut load time by 35%.", ["e1.b1"]);
  catches("qualifier_dropped", "letter", "I saved a former employer $120K a year.", ["e1.b2"]);
  passes("bullet", "Saved a projected $120K a year.", ["e1.b2"]);
  passes("bullet", "Cut load time by ~35%.", ["e1.b1"]);

  it("keeps a hedge the fact writes as an abbreviation", () => {
    const short = packWithFacts({ "e1.b2": "Est. $120K saved by retiring a vendor contract." });
    assert.deepEqual(codesAt("bullet", "Saved $120K.", ["e1.b2"], {}, short), ["qualifier_dropped"]);
    assert.deepEqual(codesAt("bullet", "Saved $120K by retiring a vendor contract.", ["e1.b2"], {}, short), ["qualifier_dropped"]);
    assert.deepEqual(codesAt("bullet", "Saved an estimated $120K.", ["e1.b2"], {}, short), []);
    assert.deepEqual(codesAt("bullet", "Est. $120,000 saved on a vendor contract.", ["e1.b2"], {}, short), []);
    const about = packWithFacts({ "e1.b2": "Saved approx. 40 hours a week." });
    assert.deepEqual(codesAt("bullet", "Saved 40 hours a week.", ["e1.b2"], {}, about), ["qualifier_dropped"]);
    assert.deepEqual(codesAt("bullet", "Saved about 40 hours a week.", ["e1.b2"], {}, about), []);
  });

  it("keeps a hedge on every amount it covers", () => {
    const both = packWithFacts({ "e1.b2": "Estimated savings of $40K annually and $20K quarterly." });
    const codes = (text: string) => codesAt("bullet", text, ["e1.b2"], {}, both);
    assert.deepEqual(codes("Saved $40K annually and $20K quarterly."), ["qualifier_dropped", "qualifier_dropped"]);
    assert.deepEqual(codes("Saved $20K quarterly."), ["qualifier_dropped"]);
    assert.deepEqual(codes("Saved an estimated $40K annually. Saved $20K quarterly."), ["qualifier_dropped"]);
    assert.deepEqual(codes("Saved an estimated $40K annually and $20K quarterly."), []);
    assert.deepEqual(codes("Projected savings: $20K a quarter."), []);
    assert.deepEqual(codes("Saved an estimated $20K quarterly and an estimated $40K annually."), []);
  });

  it("keeps a hedge on every amount of a list with commas", () => {
    const list = packWithFacts({ "e1.b2": "Estimated savings of $40K annually, $20K quarterly and $10K monthly." });
    const codes = (text: string) => codesAt("bullet", text, ["e1.b2"], {}, list);
    for (const text of ["Saved $40K annually.", "Saved $20K quarterly.", "Saved $10K monthly."]) {
      assert.deepEqual(codes(text), ["qualifier_dropped"], text);
    }
    assert.deepEqual(codes("Saved an estimated $40K annually, $20K quarterly and $10K monthly."), []);
    assert.deepEqual(codes("Saved an estimated $20K quarterly."), []);
  });

  it("does not accept a hedge next to a word that claims precision", () => {
    catchesPrecision("Exceeded estimated savings and saved exactly $120K.");
    catchesPrecision("Beat the estimate by saving a full $120K a year.");
    catchesPrecision("Estimated savings came to precisely $120K.");
    assert.deepEqual(codesAt("bullet", "Ran bookings for exactly 85 clinics.", ["e1.b0"]), []);
    function catchesPrecision(text: string) {
      assert.deepEqual(codesAt("bullet", text, ["e1.b2"]), ["qualifier_dropped"], text);
    }
  });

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

  for (const claim of [
    "no service interruptions", "zero service interruptions", "no unplanned outages", "without any customer complaints",
    "no data loss", "no losses", "without interruption", "no failures", "zero known regressions", "no production incidents",
    "0 outages", "no error",
  ]) {
    catches("absolute_unsupported", "bullet", `Ran the booking service with ${claim}.`, ["e1.b0"]);
  }
  passes("project", "Moved carrier records with no downtime.", ["e0.s1.b1"]);
  passes("project", "Moved carrier records without interruption.", ["e0.s1.b1"]);
  passes("project", "Moved carrier records with zero service interruptions.", ["e0.s1.b1"]);
  catches("absolute_unsupported", "project", "Moved carrier records with no data loss.", ["e0.s1.b1"]);
  for (const claim of ["with no outages or data loss", "without any service interruptions and customer complaints", "with zero outages or production incidents", "with no outages, interruptions or data loss"]) {
    catches("absolute_unsupported", "project", `Moved carrier records ${claim}.`, ["e0.s1.b1"]);
  }
  it("traces even the last coordinated noun after multiple modified nouns", () => {
    const missingLoss = packWithFacts({ "e0.s1.b1": "Moved records with no service interruptions or production incidents." });
    const text = "Moved carrier records with no service interruptions, production incidents or data loss.";
    assert.deepEqual(codesAt("project", text, ["e0.s1.b1"], {}, missingLoss), ["absolute_unsupported"]);
  });
  it("checks coordinated downtime and loss independently in either order", () => {
    const loss = packWithFacts({ "e0.s1.b1": "Moved records with no data loss." });
    const both = packWithFacts({ "e0.s1.b1": "Moved records with no outages or data loss." });
    const text = "Moved carrier records with no data loss or service interruptions.";
    assert.deepEqual(codesAt("project", text, ["e0.s1.b1"], {}, loss), ["absolute_unsupported"]);
    assert.deepEqual(codesAt("project", text, ["e0.s1.b1"], {}, both), []);
  });
  it("reads no and zero before the same noun as one claim", () => {
    const none = packWithFacts({ "e1.b0": "Ran the booking service with no errors or complaints." });
    assert.deepEqual(codesAt("bullet", "Ran the booking service with zero errors.", ["e1.b0"], {}, none), []);
    assert.deepEqual(codesAt("bullet", "Ran the booking service with no complaints.", ["e1.b0"], {}, none), []);
    assert.deepEqual(codesAt("bullet", "Ran the booking service with no defects.", ["e1.b0"], {}, none), ["absolute_unsupported"]);
    const errors = packWithFacts({ "e1.b0": "Ran the booking service with no errors." });
    assert.deepEqual(codesAt("bullet", "Ran bookings with no errors or complaints.", ["e1.b0"], {}, errors), ["absolute_unsupported"]);
  });

  it("does not read the end of a larger percentage as 100%", () => {
    const grown = packWithFacts({ "e1.b0": "Led three engineers on a booking service for 85 clinics and grew bookings by 1100%." });
    assert.deepEqual(codesAt("bullet", "Led three engineers and grew bookings by 1,100%.", ["e1.b0"], {}, grown), []);
    assert.deepEqual(codesAt("bullet", "Led three engineers and grew bookings by 2.100%.", ["e1.b0"]), ["number_untraced"]);
    assert.deepEqual(codesAt("bullet", "Led three engineers and moved 100% of bookings.", ["e1.b0"], {}, grown), ["absolute_unsupported"]);
  });

  it("reports zero downtime once, not also as an untraced number", () => {
    const codes = codesAt("bullet", "Ran the booking service with zero downtime.", ["e1.b0"]);
    assert.deepEqual(codes, ["absolute_unsupported"]);
  });
});

describe("checkDraft: banned text", () => {
  catches("banned_phrase", "bullet", "Leveraged the booking service.", ["e1.b0"]);
  catches("banned_phrase", "bullet", "Led engineers — and the booking service.", ["e1.b0"]);
  catches("banned_claim", "summary", "Acting head of engineering.", ["e1.b0"]);
  catches("client_name", "bullet", "Led the booking service for Vossbridge Mutual.", ["e1.b0"]);
  catches("client_name", "letter", "I led work for vossbridge mutual.", ["e1.b0"]);
  passes("bullet", "Led engineers on the booking service.", ["e1.b0"]);
  // A quote from a fact file tied to a project is banned in lines that cite that project, and only there.
  catches("banned_claim", "letter", "I built a proof of concept that replaced the claims team.", ["d.lan.5"]);
  catches("banned_claim", "letter", "I led three engineers and built a REVOLUTIONARY proof of concept.", ["e1.b0", "d.lan.5"]);
  passes("project", "Portal that replaced the claims team.", ["e0.s1.b0"]);
  passes("bullet", "Built a revolutionary booking service.", ["e1.b0"]);
  // From a file with no scope it is banned everywhere, with the plain inflections of a single word.
  it("bans a quote from an unscoped file in every field", () => {
    const unscoped = packWith((p) => { for (const rule of p.banned) delete rule.scope; });
    assert.deepEqual(codesAt("bullet", "Built a revolutionary booking service.", ["e1.b0"], {}, unscoped), ["banned_claim"]);
    assert.deepEqual(codesAt("project", "Portal that replaced the claims team.", ["e0.s1.b0"], {}, unscoped), ["banned_claim"]);
    const draft = cleanDraft();
    draft.cv.headline = "Revolutionary Product Engineer";
    const codes = (usePack: Pack) => check(draft, {}, {}, usePack).filter((i) => i.code === "banned_claim").map((i) => i.where);
    assert.deepEqual(codes(unscoped), ["cv.headline"]);
    assert.deepEqual(codes(pack), []);
  });
  passes("bullet", "Built the booking service with a team of three.", ["e1.b0"]);
  passes("bullet", "Led the evolution of the booking service.", ["e1.b0"]);

  // Any run of characters that are not letters or digits separates words; a client name also matches with none.
  for (const name of ["vossbridge/mutual", "Vossbridge. Mutual", "Vossbridge_Mutual", "Vossbridge & Mutual", "VossbridgeMutual", "Vossbridge-Mutual", "Voss-bridge Mutual", "V.o.s.s.b.r.i.d.g.e Mutual", "Vossbridge Mutual's"]) {
    catches("client_name", "bullet", `Led the booking service for ${name}.`, ["e1.b0"]);
  }
  passes("bullet", "Led the booking service with mutual respect.", ["e1.b0"]);
  catches("banned_claim", "letter", "I led three engineers in today's fast, moving world.", ["e1.b0"]);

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

describe("checkDraft: banned content in every printable string", () => {
  const CLIENT = "Vossbridge Mutual";
  const fields: [string, (copy: Pack) => void, string][] = [
    ["a selected role title", (p) => { p.roles[1].title = `Software Engineer, Bramblewick Health (for ${CLIENT})`; }, "cv.e1.title"],
    ["a role location", (p) => { p.roles[1].location = `${CLIENT} campus`; }, "cv.e1.location"],
    ["a project heading of the master CV", (p) => { p.roles[0].subroles[1].heading = `Harbor for ${CLIENT}`; }, "cv.e0.s1.title"],
    ["a side-project name", (p) => { p.sideProjects[0].name = `Pebblecast for ${CLIENT}`; }, "cv.p0.name"],
    ["a side-project link label", (p) => { p.sideProjects[0].linkLabel = `${CLIENT} demo`; }, "cv.p0.link"],
    ["a side-project link", (p) => { p.sideProjects[0].linkUrl = "https://vossbridge-mutual.example.test"; }, "cv.p0.link"],
    ["an education line", (p) => { p.education[0].text = `Training at ${CLIENT}`; }, "cv.education.0"],
    ["a certification", (p) => { p.certifications[0].text = `${CLIENT} Certified Administrator`; }, "cv.certifications.0"],
    ["a contact link", (p) => { p.contact.links[0].label = `${CLIENT} portfolio`; }, "cv.contact.links.0"],
    ["the contact location", (p) => { p.contact.location = `c/o ${CLIENT}`; }, "cv.contact.location"],
  ];
  for (const [name, change, where] of fields) {
    it(`flags a client name in ${name}`, () => {
      const issues = check(cleanDraft(), {}, {}, packWith(change));
      assert.deepEqual(issues.map((i) => [i.code, i.severity, i.where]), [["client_name", "error", where]]);
    });
  }

  it("checks what the support CV, letter and curated JSON actually copy", async () => {
    const roleKind = (await loadRoleKinds("config/cv/role-kinds")).find((kind) => kind.id === "customer-support");
    assert.ok(roleKind);
    const selected = packWith((p) => {
      p.name = "ODETTE MARLOWFEN";
      p.education[0].text = "BSc Computing — Eastmere Institute";
      p.sideProjects[0].name = "Pebblecast — Alerts";
      p.contact.links = [{ label: "Engineering portfolio", url: "https://vossbridge-mutual.example.test" }];
      p.roles[1].location = "Eastmere — Remote";
      p.roles[0].subroles[1].heading = "Harbor — Onboarding";
      p.certifications[0].text = `Training at ${CLIENT}`;
    });
    assert.deepEqual(check(cleanDraft(), { roleKind }, {}, selected), []);
    selected.contact.links.push({ label: "LinkedIn", url: "vossbridge-mutual.example.test" });
    selected.education[0].text += ` — ${CLIENT}`;
    selected.sideProjects[0].name += ` — ${CLIENT}`;
    assert.deepEqual(check(cleanDraft(), { roleKind }, {}, selected).map((i) => [i.code, i.severity, i.where]), [
      ["client_name", "error", "cv.contact.links.0"],
      ["client_name", "error", "cv.p0.name"],
      ["client_name", "error", "cv.education.0"],
    ]);
  });

  it("blocks an exact dotted-I client in a copied title as well as its squashed forms", () => {
    const master: unknown = JSON.parse(readFileSync(join(process.cwd(), "tests/fixtures/cv-pack/master_cv.json"), "utf8"));
    const { banned } = packFromSources({
      master, docs: [], guides: { voice: "", story: "" }, examples: [], manifest: { clientNames: ["İzfern Labs"] },
    });
    for (const name of ["İzfern Labs", "İzfernLabs", "izfern labs"]) {
      const changed = packWith((p) => { p.banned = banned; p.roles[1].title += ` for ${name}`; });
      assert.deepEqual(check(cleanDraft(), {}, {}, changed).map((i) => [i.code, i.severity, i.where]),
        [["client_name", "error", "cv.e1.title"]], name);
    }
  });

  it("flags a banned claim in a pack field as an error and a banned phrase as a warning", () => {
    const claim = packWith((p) => { p.certifications[0].text = "Acting Head of Engineering certificate"; });
    assert.deepEqual(
      check(cleanDraft(), {}, {}, claim).map((i) => [i.code, i.severity, i.where]),
      [["banned_claim", "error", "cv.certifications.0"]]
    );
    const phrase = packWith((p) => { p.education[0].text = "BSc Computing — Eastmere Institute"; });
    assert.deepEqual(
      check(cleanDraft(), {}, {}, phrase).map((i) => [i.code, i.severity, i.where]),
      [["banned_phrase", "warn", "cv.education.0"]]
    );
  });

  it("leaves alone pack fields the draft does not print", () => {
    const unused = packWith((p) => {
      p.roles[2].title = `Support Engineer, ${CLIENT}`;
      p.education.push({ id: "ed1", text: `Course at ${CLIENT}` });
    });
    const draft = cleanDraft();
    draft.cv.roles.pop();
    const roles: Plan["roles"] = [plan.roles[0], plan.roles[1], { roleId: "e2", treatment: "omit" }];
    assert.deepEqual(check(draft, {}, { roles }, unused), []);
  });

  it("lists every string of the draft, and every pack field the draft selects, under a path with no private text", () => {
    const draft = cleanDraft();
    const listed = printableStrings(draft, pack);
    const ids = new Set(["roleId", "subroleId", "projectId", "factIds", "educationIds", "certificationIds"]);
    const strings = (value: unknown, key = ""): string[] => {
      if (ids.has(key)) return [];
      if (typeof value === "string") return [value];
      if (Array.isArray(value)) return value.flatMap((entry) => strings(entry, key));
      if (value !== null && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => strings(v, k));
      return [];
    };
    const written = strings(draft);
    assert.ok(written.length > 25);
    for (const text of written) {
      assert.ok(listed.some((entry) => entry.text === text && entry.source === "draft"), text);
    }
    assert.deepEqual(
      listed.filter((entry) => entry.source === "pack").map((entry) => entry.where),
      [
        "cv.name", "cv.contact.location", "cv.contact.phone", "cv.contact.email", "cv.contact.links.0", "cv.contact.links.0",
        "cv.e0.title", "cv.e0.location", "cv.e0.years", "cv.e0.s0.title", "cv.e0.s1.title",
        "cv.e1.title", "cv.e1.location", "cv.e1.years", "cv.e2.title", "cv.e2.years",
        "cv.p0.name", "cv.p0.link", "cv.p0.link", "cv.education.0", "cv.certifications.0",
      ]
    );
    for (const { where } of listed) assert.match(where, /^(?:cv|letter|reply)(?:\.[a-zA-Z0-9]+)*$/);
  });

  it("keeps model-written ids out of the path of a string it cannot place", () => {
    const draft = cleanDraft();
    draft.cv.roles[2].roleId = "Secret Name";
    draft.cv.roles[2].bullets![0].text = `Answered tickets for ${CLIENT}.`;
    const issues = check(draft).filter((i) => i.code === "client_name");
    assert.deepEqual(issues.map((i) => i.where), ["cv.roles.2.b0"]);
  });
});

describe("checkDraft: limits", () => {
  const limited = (limits: Partial<CheckContext["config"]["limits"]>): Partial<CheckContext> => ({
    config: { ...ctx.config, limits: { ...ctx.config.limits, ...limits } },
  });

  it("reports a text longer than the limit instead of checking part of it", () => {
    const long = `Led three engineers on the booking service. ${"Kept it running. ".repeat(12)}Leveraged Terraform for ${"Vossbridge Mutual"}.`;
    const issues = check(draftWith("bullet", long, ["e1.b0"]), limited({ maxTextChars: 200 }));
    assert.deepEqual(issues.map((i) => [i.code, i.severity, i.where]), [["structure", "error", "cv.e1.b0"]]);
    assert.match(issues[0].message, /CV_CHECK_MAX_TEXT_CHARS/);
    assert.doesNotMatch(issues[0].message, /Vossbridge/);
  });

  it("does not let a fact longer than the limit support anything", () => {
    const codes = codesAt("bullet", "Led three engineers for 85 clinics.", ["e1.b0"], limited({ maxTextChars: 60 }));
    assert.ok(codes.includes("structure"), `${codes}`);
    assert.ok(codes.includes("number_untraced"), `${codes}`);
  });

  it("reports a cited fact whose section heading is too long to read", () => {
    const long = packWith((p) => { p.facts["e1.b0"].section = `${"Background ".repeat(40)}proof of concept`; });
    const issues = check(draftWith("bullet", "Led three engineers.", ["e1.b0"]), limited({ maxTextChars: 300 }), {}, long);
    const issue = issues.find((i) => i.where === "cv.e1.b0");
    assert.equal(issue?.code, "structure");
    assert.match(issue?.message ?? "", /heading.*CV_CHECK_MAX_TEXT_CHARS/);
    assert.doesNotMatch(issue?.message ?? "", /Background/);
  });

  it("reports a job description longer than the limit and takes nothing from it", () => {
    const issues = check(cleanDraft(), limited({ maxSourceChars: 40 }));
    const found = issues.map((i) => `${i.code}@${i.where}`);
    assert.ok(found.includes("structure@input.jobDescription"), `${found}`);
    assert.ok(found.includes("number_untraced@letter.p1"), `${found}`);
  });
});

describe("checkDraft: printable text without citations", () => {
  type Change = (draft: Draft) => void;
  const found = (change: Change, overrides: Partial<CheckContext> = {}, usePack: Pack = pack) => {
    const draft = cleanDraft();
    change(draft);
    return [...new Set(check(draft, overrides, {}, usePack).map((i) => `${i.code}@${i.where}`))].sort();
  };
  const category = (text: string): Change => (d) => { d.cv.skills[0].category = text; };
  const greeting = (text: string): Change => (d) => { d.letter!.greeting = text; };
  const closing = (text: string): Change => (d) => { d.letter!.closing = text; };
  const headline = (text: string): Change => (d) => { d.cv.headline = text; };

  it("allows no number and no absolute", () => {
    assert.deepEqual(found(category("Tools used for 50 years with 100% uptime")), [
      "absolute_unsupported@cv.skills.0", "number_untraced@cv.skills.0",
    ]);
    assert.deepEqual(found(closing("Always flawless,")), ["absolute_unsupported@letter.closing"]);
    assert.deepEqual(found(greeting("Dear team of your 500 depots,")), ["number_untraced@letter.greeting"]);
    // A fact is no help: these fields cite nothing.
    assert.deepEqual(found(headline("Product Engineer for 85 clinics")), ["number_untraced@cv.headline"]);
    assert.deepEqual(found(headline("Product Engineer, zero downtime")), ["absolute_unsupported@cv.headline"]);
    assert.deepEqual(found((d) => { d.cv.skills[0].items = ["React", "85 clinics"]; }), ["number_untraced@cv.skills.0"]);
  });

  it("accepts the pack's own value, and the role the request or the job description names", () => {
    const own = packWith((p) => {
      p.skills[0].category = "Top 3 Languages";
      p.skills[0].items.push("Zapier 2 Beta");
    });
    assert.deepEqual(found((d) => { d.cv.skills[0] = { category: "Top 3 Languages", items: ["zapier 2 beta"] }; }, {}, own), []);
    assert.deepEqual(found(headline("Level 3 Engineer"), { role: "Level 3 Engineer" }), []);
    assert.deepEqual(found(headline("Level 3 Engineer with 9 awards"), { role: "Level 3 Engineer" }), [
      "number_untraced@cv.headline",
    ]);
    assert.deepEqual(found(greeting("Dear Depot 54 team,"), { company: "Depot 54" }), []);
  });

  it("leaves ordinary greetings, closings and labels alone", () => {
    for (const text of ["All the best,", "Best wishes,", "With kind regards,", "Thank you and best regards,"]) {
      assert.deepEqual(found(closing(text)), [], text);
    }
    for (const text of ["Dear Hiring Manager,", "Hello,", "Dear all,"]) assert.deepEqual(found(greeting(text)), [], text);
    for (const text of ["First-line support", "Languages and databases"]) assert.deepEqual(found(category(text)), [], text);
  });
});

describe("checkDraft: ids and placeholders in printed text", () => {
  const at = (where: string, change: (draft: Draft) => void, usePack: Pack = pack) => {
    const draft = cleanDraft();
    change(draft);
    return check(draft, {}, {}, usePack).filter((i) => i.where === where).map((i) => i.code);
  };

  it("refuses brackets and braces everywhere", () => {
    for (const text of ["Led the booking service [client name].", "Led the booking service {team}.", "Led the booking] service."]) {
      assert.deepEqual(codesAt("bullet", text, ["e1.b0"]), ["structure"], text);
    }
    assert.deepEqual(at("letter.greeting", (d) => { d.letter!.greeting = "Dear [team],"; }), ["structure"]);
    const odd = packWith((p) => { p.roles[1].title = "Software Engineer, Bramblewick Health [check]"; });
    assert.deepEqual(at("cv.e1.title", () => {}, odd), ["structure"]);
  });

  it("finds known ids at punctuation boundaries in copied titles, not prefixes of longer tokens", () => {
    for (const range of ["e1.b0–e1.b2", "e1.b0-e9.b9", "e9.b9-E1.B2", "e1.b0.e1.b2"]) {
      const odd = packWith((p) => { p.roles[1].title = `Engineer, ${range}`; });
      assert.deepEqual(at("cv.e1.title", () => {}, odd), ["structure"], range);
    }
    const plain = packWith((p) => { p.roles[1].title = "Engineer, xe1.b0 e1.b00 e1.b2x"; });
    assert.deepEqual(at("cv.e1.title", () => {}, plain), []);
  });

  it("refuses a fact id of the pack in any field", () => {
    assert.ok(codesAt("bullet", "Led the booking service (e1.b0).", ["e1.b0"]).includes("structure"));
    assert.ok(codesAt("bullet", "Led the booking service, E1.B0/e1.b1.", ["e1.b0"]).includes("structure"));
    assert.ok(codesAt("reply", "Thanks for writing. I have built portals in React d.lan.5.", ["e0.s1.b0"]).includes("structure"));
    const odd = packWith((p) => { p.roles[1].title = "Software Engineer \u2014 Bramblewick Health e1.b0"; });
    const issues = check(cleanDraft(), {}, {}, odd).filter((i) => i.where === "cv.e1.title" && i.code === "structure");
    assert.equal(issues.length, 1);
    assert.equal(issues[0].severity, "error");
    assert.match(issues[0].message, /master CV/);
    // An id that names no fact is ordinary text for this rule.
    assert.equal(codesAt("bullet", "Led the booking service e9.b9.", ["e1.b0"]).includes("structure"), false);
  });
});

describe("checkDraft: text the document builders would refuse", () => {
  const FACT = ["e1.b0"];
  for (const text of [
    "- Led three engineers on a booking service for 85 clinics.",
    "**Led** three engineers on a booking service for 85 clinics.",
    "Led three engineers on the `booking` service for 85 clinics.",
    "1. Led three engineers on a booking service for 85 clinics.",
    "Led three engineers on a <b>booking</b> service for 85 clinics.",
  ]) {
    it(`reports a bullet the builders cannot print, so the reviser is told: ${text}`, () => {
      // The numbered one is also read as an untraced number, as before.
      assert.deepEqual(codesAt("bullet", text, FACT).filter((code) => code !== "number_untraced"), ["structure"]);
    });
  }

  it("reports it in the headline, a skill and the letter too, once per line", () => {
    const draft = cleanDraft();
    draft.cv.headline = "# Product Engineer";
    draft.cv.skills = [{ category: "Tools", items: ["`React`", "*Python*"] }];
    draft.letter!.paragraphs[2].text = "> I would like to hear what the first months look like.";
    assert.deepEqual(check(draft).map((i) => [i.code, i.where]), [
      ["structure", "cv.headline"], ["structure", "cv.skills.0"], ["structure", "letter.p2"],
    ]);
  });

  it("names no text of the draft in the message", () => {
    const [issue] = check(draftWith("bullet", "**Led** three engineers on a booking service for 85 clinics.", FACT));
    assert.doesNotMatch(issue.message, /Led|booking|clinics/);
  });

  it("leaves alone text that only needs its spacing tidied, and the reply, which is not built into a document", () => {
    assert.deepEqual(codesAt("bullet", "  Led three engineers on a booking  service for 85 clinics. ", FACT), []);
    assert.deepEqual(codesAt("reply", "- Thanks for writing. I have built portals in React and Node.js.", ["e0.s1.b0"]), []);
  });
});

describe("checkDraft: superseded skills", () => {
  it("does not accept a skill whose group a fact file replaced", () => {
    const master: unknown = JSON.parse(readFileSync(join(process.cwd(), "tests/fixtures/cv-pack/master_cv.json"), "utf8"));
    const replaced = packFromSources({
      master,
      docs: [{ file: "notes.md", text: "- Runs a weekly review." }],
      guides: { voice: "", story: "" },
      examples: [],
      manifest: { docs: [{ file: "notes.md", supersedes: ["sk1"] }] },
    });
    const draft = cleanDraft();
    draft.cv.roles = [draft.cv.roles[1]];
    draft.cv.sideProjects = [];
    draft.cv.skills = [{ category: "Tools", items: ["Docker", "Python"] }];
    delete draft.letter;
    delete draft.reply;
    const factIds = ["e0.s1.b0", "e1.b0", "e1.b1", "e1.b2", "sk0", "ed0", "ct0"];
    const issues = checkDraft(draft, { ...plan, roles: [plan.roles[1]], factIds }, replaced, ctx);
    assert.deepEqual(issues.map((i) => [i.code, i.where]), [["skill_untraced", "cv.skills.0"]]);
    assert.match(issues[0].message, /Docker/);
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
    // The topic is allowed, but the sentence is about the candidate, so a cited fact must still name the tool.
    assert.deepEqual(
      check(draft, { jobDescription: AI_JOB }, { jdAsksForAiCoding: true }).map((i) => [i.code, i.where]),
      [["term_untraced", "letter.p1"]]
    );
    const paired = packWithFacts({ "e1.b0": "Led a team of three engineers on the booking service used by 85 clinics, pairing with Copilot." });
    assert.deepEqual(check(draft, { jobDescription: AI_JOB }, { jdAsksForAiCoding: true }, paired), []);
    assert.equal(topics(check(draft, {}, {}, paired)), 1);
  });
});

describe("checkDraft: conditional topics, each tool the job can name", () => {
  for (const tool of ["Aider", "Cline"]) {
    it(`lets the draft mention ${tool} when the job asks for it`, () => {
      const draft = draftWith("letter", `I led three engineers and write code with ${tool}.`, ["e1.b0"]);
      const paired = packWithFacts({ "e1.b0": `Led a team of three engineers on the booking service used by 85 clinics, pairing with ${tool}.` });
      const asked = { jobDescription: `${JOB}\nOur engineers pair with ${tool} every day.` };
      assert.deepEqual(check(draft, asked, { jdAsksForAiCoding: true }, paired), []);
      assert.deepEqual(check(draft, {}, { jdAsksForAiCoding: true }, paired).map((i) => i.code), ["conditional_topic"]);
    });
  }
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

describe("skillsFromFacts", () => {
  it("names each skill that is not on the master skills list, with the planned facts that mention it", () => {
    // The code check finds the word in a planned fact and cannot tell that the fact denies the skill.
    const usePack = packWithFacts({ "e2.b0": "Has read about Kubernetes but never ran it." });
    const draft = cleanDraft();
    draft.cv.skills = [
      { category: "Tools", items: ["React", "AWS (Lambda, S3)", "nodejs"] },
      { category: "Platforms", items: ["Kubernetes", "Python", "server-side caching"] },
    ];
    assert.deepEqual(check(draft, {}, {}, usePack).filter((issue) => issue.where.startsWith("cv.skills")), []);
    assert.deepEqual(skillsFromFacts(draft, plan, usePack, ctx.config), [
      { where: "cv.skills.1", skills: ["Kubernetes", "server-side caching"], factIds: ["e2.b0", "e1.b1"] },
    ]);
  });

  it("leaves out a fact the plan does not hold, and still names a skill no fact mentions", () => {
    const draft = cleanDraft();
    draft.cv.skills = [{ category: "Tools", items: ["server-side caching", "Terraform"] }];
    const factIds = plan.factIds.filter((id) => id !== "e1.b1");
    assert.deepEqual(skillsFromFacts(draft, { ...plan, factIds }, pack, ctx.config), [
      { where: "cv.skills.0", skills: ["server-side caching", "Terraform"], factIds: [] },
    ]);
  });
});

describe("keepsNumbersAndQualifiers", () => {
  const keeps = (original: string, shortened: string) => keepsNumbersAndQualifiers(original, shortened, ctx.config);

  it("passes a shorter line that still has every number, hedge, status and absolute of the original", () => {
    assert.ok(keeps("Led the weekly planning meeting for the whole team", "Led weekly planning for the team"));
    assert.ok(keeps("Cut export time from about 40 minutes to 6 minutes for the whole team", "Cut export time from about 40 minutes to 6 minutes"));
    assert.ok(keeps("Built a proof of concept that saved an estimated $40K a year in fees", "Built a prototype saving an estimated $40K a year"));
    assert.ok(keeps("Moved every customer over a weekend with no downtime at all", "Moved every customer with no downtime"));
  });

  it("refuses a line that lost a number, or has it with another unit or period", () => {
    assert.ok(!keeps("Cut export time from about 40 minutes to 6", "Cut export time to 6 minutes"));
    assert.ok(!keeps("Cut latency by 40% for 12 customers", "Cut latency by 40 for 12 customers"));
    assert.ok(!keeps("Saved $40K a year in fees", "Saved $40K in fees"));
    assert.ok(!keeps("Served 40 depots and 40 drivers", "Served 40 depots and drivers"), "a number stated twice is two numbers");
  });

  it("refuses a line that lost the hedge on a number", () => {
    assert.ok(!keeps("Cut export time from about 40 minutes to 6 minutes", "Cut export time from 40 minutes to 6 minutes"));
    assert.ok(!keeps("Saved an estimated $40K a year", "Saved $40K a year"));
    assert.ok(!keeps("Handled up to 300 calls a day", "Handled 300 calls a day"));
  });

  it("refuses a line that lost a status or an absolute", () => {
    assert.ok(!keeps("Built a proof of concept for route planning", "Built route planning"));
    assert.ok(!keeps("Ran the pilot of the new rota", "Ran the new rota"));
    assert.ok(!keeps("Moved every customer with no downtime", "Moved every customer"));
    assert.ok(!keeps("Moved every customer with no downtime", "Moved customers with no downtime"));
    assert.ok(!keeps("Never missed a delivery window", "Missed a delivery window"));
  });

  it("refuses text longer than the check reads, whatever it says", () => {
    const long = "word ".repeat(ctx.config.limits.maxTextChars);
    assert.ok(!keeps(long, "word"));
    assert.ok(!keeps("word", long));
  });
});

describe("checkDraft: ids and structure", () => {
  function only(change: (draft: Draft) => void, overrides: Partial<CheckContext> = {}): [string, string][] {
    const draft = cleanDraft();
    change(draft);
    return check(draft, overrides).map((i) => [i.code, i.where]);
  }

  it("flags ids that do not resolve, without putting model text in the path", () => {
    // The role the plan keeps is now missing too, and is named by its own id, never by the text in its place.
    assert.deepEqual(only((d) => { d.cv.roles[2].roleId = "Secret Name"; }), [["unknown_role", "cv.roles.2"], ["structure", "cv.e2"]]);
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

  it("reports a project or a side project that appears twice once, at its own label, and reads the repeat no further", () => {
    assert.deepEqual(only((d) => { d.cv.roles[0].projects!.push(d.cv.roles[0].projects![1]); }), [["structure", "cv.e0.s1"]]);
    assert.deepEqual(only((d) => { d.cv.sideProjects.push(d.cv.sideProjects[0]); }), [["structure", "cv.p0"]]);
    // The repeat is reported as a repeat and its lines are not read: the writer has to merge the two entries first.
    assert.deepEqual(
      only((d) => {
        d.cv.roles[0].projects!.push({ ...d.cv.roles[0].projects![1], bullets: [{ text: "Cut setup by 99%.", factIds: ["e0.s1.b0"] }] });
      }),
      [["structure", "cv.e0.s1"]]
    );
    const issues = check((() => { const d = cleanDraft(); d.cv.sideProjects.push(d.cv.sideProjects[0]); return d; })());
    assert.match(issues[0].message, /twice/);
  });

  it("flags a side project with no bullets, a skill group with no name or no skill, and a letter with no greeting or closing", () => {
    assert.deepEqual(only((d) => { d.cv.sideProjects[0].bullets = []; }), [["structure", "cv.p0"]]);
    assert.deepEqual(only((d) => { d.cv.skills[0].items = []; }), [["structure", "cv.skills.0"]]);
    assert.deepEqual(only((d) => { d.cv.skills[0].category = " "; }), [["structure", "cv.skills.0"]]);
    assert.deepEqual(only((d) => { d.letter!.greeting = " "; }), [["structure", "letter.greeting"]]);
    assert.deepEqual(only((d) => { d.letter!.closing = ""; }), [["structure", "letter.closing"]]);
  });

  it("flags a role, a project or a side project the plan did not keep", () => {
    const planned = (roles: Plan["roles"], sideProjectIds = ["p0"]) => check(cleanDraft(), {}, { roles, sideProjectIds }).map((i) => [i.code, i.where]);
    const [e0, e1, e2] = plan.roles;
    assert.deepEqual(planned([e0, e1, { roleId: "e2", treatment: "omit" }]), [["structure", "cv.e2"]]);
    assert.deepEqual(planned([{ ...e0, subroleIds: ["e0.s1"] }, e1, e2]), [["structure", "cv.e0.s0"]]);
    assert.deepEqual(planned([{ roleId: "e0", treatment: "full" }, e1, e2]), [["structure", "cv.e0.s0"], ["structure", "cv.e0.s1"]]);
    assert.deepEqual(planned([e0, e1, e2], []), [["structure", "cv.p0"]]);
  });

  it("needs a role that will print: a draft holding only roles the plan left out has no experience", () => {
    const draft = cleanDraft();
    draft.cv.roles = [draft.cv.roles[2]];
    const roles: Plan["roles"] = [plan.roles[0], plan.roles[1], { roleId: "e2", treatment: "omit" }];
    assert.deepEqual(check(draft, {}, { roles }).map((i) => [i.code, i.where]), [["structure", "cv.roles"], ["structure", "cv.e2"]]);
    const roleKind: RoleKind = {
      id: "x", label: "", describes: "", lead: "", condense: "",
      omitSections: ["experience"], sectionOrder: [], maxCvPages: 1, targetCvWords: 1, targetLetterWords: 1,
    };
    assert.deepEqual(check(draft, { roleKind }, { roles }).map((i) => [i.code, i.where]), [["structure", "cv.e2"]]);
  });

  it("reports a CV with no role exactly when the builder would print none", () => {
    const kind = (sectionOrder: RoleKind["sectionOrder"], omitSections: RoleKind["omitSections"] = []): RoleKind => ({
      id: "x", label: "", describes: "", lead: "", condense: "", omitSections, sectionOrder, maxCvPages: 1, targetCvWords: 1, targetLetterWords: 1,
    });
    const full: RoleKind["sectionOrder"] = ["summary", "experience", "projects", "skills", "education", "certifications"];
    const unknownRoles = cleanDraft();
    unknownRoles.cv.roles = unknownRoles.cv.roles.map((role) => ({ ...role, roleId: `${role.roleId}-unknown` }));
    const noRoles = cleanDraft();
    noRoles.cv.roles = [];
    const allOmitted: Plan["roles"] = plan.roles.map((role) => ({ roleId: role.roleId, treatment: "omit" }));
    const cases: [string, Draft, RoleKind, Plan["roles"]][] = [
      ["a kind whose sections show experience", cleanDraft(), kind(full), plan.roles],
      ["a kind whose order leaves experience out without omitting it", cleanDraft(), kind(["summary", "skills"]), plan.roles],
      ["a kind with no order at all", cleanDraft(), kind([]), plan.roles],
      ["a draft with no roles", noRoles, kind(full), plan.roles],
      ["a draft whose roles the master CV does not have", unknownRoles, kind(full), plan.roles],
      ["a plan that leaves every role out", cleanDraft(), kind(full), allOmitted],
    ];
    for (const [name, draft, roleKind, roles] of cases) {
      const planned: Plan = { ...plan, roles };
      const printsARole = assembleDocuments(draft, planned, pack, roleKind).cv.sections.some((section) => section.kind === "experience");
      const reported = check(draft, { roleKind }, { roles }).some((issue) => issue.code === "structure" && issue.where === "cv.roles");
      assert.equal(reported, !printsARole, name);
    }
    assert.equal(cases.filter(([, draft, roleKind, roles]) => check(draft, { roleKind }, { roles }).some((issue) => issue.where === "cv.roles")).length, 5);
    // Left out by name, the section is not asked for.
    const omitted = check(cleanDraft(), { roleKind: kind(["summary", "skills"], ["experience"]) }).filter((issue) => issue.where === "cv.roles");
    assert.deepEqual(omitted, []);
  });

  it("flags each role the plan keeps that the draft leaves out, a one-line role included", () => {
    assert.deepEqual(only((d) => { d.cv.roles.splice(1, 1); }), [["structure", "cv.e1"]]);
    const roles: Plan["roles"] = [plan.roles[0], { roleId: "e1", treatment: "line" }, { roleId: "e2", treatment: "omit" }];
    const draft = cleanDraft();
    draft.cv.roles = [draft.cv.roles[0]];
    assert.deepEqual(check(draft, {}, { roles }).map((i) => [i.code, i.where]), [["structure", "cv.e1"]]);
    const roleKind: RoleKind = {
      id: "x", label: "", describes: "", lead: "", condense: "",
      omitSections: ["experience"], sectionOrder: [], maxCvPages: 1, targetCvWords: 1, targetLetterWords: 1,
    };
    assert.deepEqual(check(draft, { roleKind }, { roles }), [], "nothing is missing from a section that does not print");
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
      omitSections: ["skills"], sectionOrder: ["summary", "experience", "projects", "education", "certifications"], maxCvPages: 1, targetCvWords: 1, targetLetterWords: 1,
    };
    assert.deepEqual(only((d) => { d.cv.skills = []; }, { roleKind }), []);
  });
});

// Facts are fixed, wording is free: honest rewordings of the fixture facts (combined, shortened,
// reordered, number spellings swapped, job terms for skills the person has) must raise nothing.
describe("checkDraft: work on the largest draft the parser lets through", () => {
  /** Runs `run` and counts how many times a `some` callback was called inside it, whatever list it was on. */
  function countSomeCalls<T>(run: () => T): { result: T; calls: number } {
    const original = Array.prototype.some;
    let calls = 0;
    Array.prototype.some = function some(this: unknown[], test: (value: unknown, index: number, list: unknown[]) => unknown, thisArg?: unknown): boolean {
      return original.call(this, (value: unknown, index: number, list: unknown[]) => {
        calls += 1;
        return test.call(thisArg, value, index, list);
      });
    };
    try {
      return { result: run(), calls };
    } finally {
      Array.prototype.some = original;
    }
  }

  /** The clean draft with one role's bullets replaced by `lines` bullets that each cite the same `perLine` made-up facts. */
  function madeUpCitations(lines: number, perLine: number): Draft {
    const draft = cleanDraft();
    const factIds = Array.from({ length: perLine }, (_, i) => `x${i}`);
    draft.cv.roles[1].bullets = Array.from({ length: lines }, () => ({ text: "Kept the service running.", factIds }));
    return draft;
  }

  it("reports one issue per made-up citation, so the citation limit bounds the issues", () => {
    const { maxDraftCitations, maxCitationsPerLine } = getParseLimits();
    const lines = Math.floor(maxDraftCitations / maxCitationsPerLine);
    const unknown = check(madeUpCitations(lines, maxCitationsPerLine)).filter((issue) => issue.code === "unknown_fact_id");
    assert.equal(unknown.length, lines * maxCitationsPerLine);
    assert.ok(unknown.length <= maxDraftCitations);
  });

  it("does not compare each new issue with every issue before it: twice the citations is about twice the comparisons", () => {
    const small = countSomeCalls(() => check(madeUpCitations(20, 40))).calls;
    const large = countSomeCalls(() => check(madeUpCitations(40, 40))).calls;
    // Comparing every issue with the ones before it would make this four times, and 320,000 calls more.
    assert.ok(large < small * 2.5, `${small} calls for 800 citations, ${large} for 1,600`);
  });

  it("still reports a repeated issue once", () => {
    const issues = check(madeUpCitations(1, 3));
    const keys = issues.map((issue) => JSON.stringify([issue.code, issue.where, issue.message]));
    assert.equal(new Set(keys).size, keys.length);
    const draft = cleanDraft();
    draft.cv.roles[1].bullets![0] = { text: "Kept the service running.", factIds: ["x0", "x0", "x0"] };
    assert.equal(check(draft).filter((issue) => issue.code === "unknown_fact_id").length, 1);
  });
});

describe("checkDraft: honest rewordings are not flagged", () => {
  const found = (draft: Draft) => check(draft).map((issue) => `${issue.code} at ${issue.where}: ${issue.message}`);
  const rewordings: [LineName, string, string[]][] = [
    ["bullet", "Headed a three-person engineering team behind a booking service that 85 clinics use.", ["e1.b0"]],
    ["bullet", "Booking service for 85 community clinics, delivered with a team of 3 engineers.", ["e1.b0", "e1.blurb"]],
    ["bullet", "Led three engineers and trimmed page load time by around 35% through server-side caching.", ["e1.b0", "e1.b1"]],
    ["bullet", "Server-side caching cut page load time roughly 35%.", ["e1.b1"]],
    ["bullet", "Retired a vendor contract, saving an estimated $120,000 annually.", ["e1.b2"]],
    ["bullet", "Ended a vendor contract for projected savings of $120K per year.", ["e1.b2"]],
    ["bullet", "Scheduling tools for community clinics: 85 of them used the booking service.", ["e1.blurb", "e1.b0"]],
    ["bullet", "Saved est. $120K/yr by retiring a vendor contract.", ["e1.b2"]],
    ["bullet", "Reduced page load time by ~35% via caching.", ["e1.b1"]],
    ["bullet", "85-clinic booking service led with a team of three.", ["e1.b0"]],
    ["project", "Moved twelve hundred carrier records to PostgreSQL.", ["e0.s1.b1"]],
    ["project", "Rebuilt Harbor's onboarding portal with React and Node.js; setup now takes 4 hours, down from 3 days.", ["e0.s1.b0", "e0.s1.h"]],
    ["project", "Carrier setup fell from three days to four hours after a React and NodeJS rebuild.", ["e0.s1.b0"]],
    ["project", "Migrated 1,200 carrier records to Postgres with zero downtime.", ["e0.s1.b1"]],
    ["project", "Zero-downtime move of 1.2K carrier records into PostgreSQL.", ["e0.s1.b1"]],
    ["side", "Hiker weather alerts in TypeScript, shipped with Docker.", ["p0.b0"]],
    ["summary", "Engineer who has led a team of three, rebuilt a carrier portal in React and works in PostgreSQL, TypeScript and Docker.", ["e1.b0", "e0.s1.b0", "sk0", "sk1"]],
    ["summary", "Product engineer: React and Node.js portals, Python scripting, AWS (S3, Lambda) and SQL.", ["e0.s1.b0", "e2.b0", "sk0", "sk1"]],
    ["letter", "At Bramblewick Health I led a team of three on the booking service that 85 clinics rely on. Fernhollow Freight runs tools for 500 depots, and that scale is familiar ground.", ["e1.b0"]],
    ["letter", "I rebuilt an onboarding portal in React and Node.js, and I have worked with PostgreSQL. Terraform is part of your stack, and small changes shipped often suit it.", ["e0.s1.b0", "sk1"]],
    ["letter", "My last team was three engineers, and our booking service reached 85 clinics.", ["e1.b0"]],
    ["reply", "Thanks for getting in touch about the Product Engineer role. I cut carrier setup from 3 days to 4 hours by rebuilding a portal in React.", ["e0.s1.b0"]],
  ];
  for (const [name, text, factIds] of rewordings) {
    it(`allows ${name}: ${text}`, () => assert.deepEqual(found(draftWith(name, text, factIds)), []));
  }

  it("allows rewordings of a blurb, a proof-of-concept project, a short role and the headline", () => {
    const draft = cleanDraft();
    draft.cv.headline = "Senior Product Engineer";
    draft.cv.roles[0].blurb = { text: "Software for 40 regional freight carriers.", factIds: ["e0.blurb"] };
    draft.cv.roles[0].projects![0].bullets = [
      { text: "Sorted an estimated 40% of test claims with no person involved, typically answering in under 2 seconds.", factIds: ["d.lan.6", "d.lan.7"] },
      { text: "Python service on AWS Lambda, with results kept in S3.", factIds: ["d.lan.5", "d.lan.20"] },
    ];
    draft.cv.roles[2].bullets = [
      { text: "Wrote Python scripts for common fixes while answering 30+ customer tickets daily.", factIds: ["e2.b0"] },
    ];
    assert.deepEqual(found(draft), []);
  });
});

// The same promise for the tracing rules: periods, counted nouns, shares, hedged lists, zero claims, the character
// set, request names and sentences about the company.
describe("checkDraft: honest rewordings under the tracing rules are not flagged", () => {
  const rewordings: [LineName, string, string[]][] = [
    ["bullet", "Estimated annual savings: $120K, from ending a vendor contract.", ["e1.b2"]],
    ["bullet", "Ended a vendor contract worth an estimated $120K per annum.", ["e1.b2"]],
    ["bullet", "Yearly savings of roughly $120K (estimated) after retiring a vendor contract.", ["e1.b2"]],
    ["bullet", "Three engineers, a booking service, 85 clinics.", ["e1.b0"]],
    ["bullet", "Ran a crew of 3 engineers; the booking service they built is used at 85 clinics.", ["e1.b0"]],
    ["bullet", "Took about 35% off page load times.", ["e1.b1"]],
    ["bullet", "Pages now load in about 35% less time, thanks to server-side caching.", ["e1.b1"]],
    ["bullet", "Led \u201Cbookings\u201D \u2013 three engineers\u2019 work, used by 85\u00A0clinics.", ["e1.b0"]],
    ["project", "Moved 1,200 carrier records to PostgreSQL with no service interruption.", ["e0.s1.b1"]],
    ["project", "Setup for carriers now takes 4 hours rather than 3 days.", ["e0.s1.b0"]],
    ["project", "Rebuilt the carrier portal in React and Node.js: 3 days of setup became 4 hours.", ["e0.s1.b0"]],
    ["side", "Weather alerts for hikers: a TypeScript side project, packaged with Docker.", ["p0.b0"]],
    ["summary", "Engineer who led a three-person team, cut page load time by about 35% and saved an estimated $120K a year.", ["e1.b0", "e1.b1", "e1.b2"]],
    ["letter", "I led three engineers on a booking service. The Product Engineer role at Fernhollow Freight asks for the same steady work.", ["e1.b0"]],
    ["letter", "We were a team of three, and our service reached 85 clinics. You run 500 depots, so reliability matters to you too.", ["e1.b0"]],
    ["letter", "At Bramblewick Health we cut page load time by about 35%, and I would enjoy doing the same for you.", ["e1.b1"]],
    ["reply", "Thank you for the note. My CV is attached: I rebuilt a portal in React and cut carrier setup from 3 days to 4 hours.", ["e0.s1.b0"]],
  ];
  for (const [name, text, factIds] of rewordings) {
    it(`allows ${name}: ${text}`, () => {
      const issues = check(draftWith(name, text, factIds)).map((issue) => `${issue.code} at ${issue.where}: ${issue.message}`);
      assert.deepEqual(issues, []);
    });
  }
});
