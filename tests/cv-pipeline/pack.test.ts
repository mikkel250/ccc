import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deriveYears,
  loadPack,
  normaliseTitle,
  packFromSources,
  type PackSources,
} from "../../app/api/lib/cv-pipeline/pack";
import { ServiceError } from "../../app/api/lib/errors";

const FIXTURE = join(process.cwd(), "tests/fixtures/cv-pack");
const extractDocxText = (buffer: Buffer) => `docx:${buffer.length > 0}`;
const master: unknown = JSON.parse(readFileSync(join(FIXTURE, "master_cv.json"), "utf8"));

function sources(overrides: Partial<PackSources> = {}): PackSources {
  return { master, docs: [], guides: { voice: "", story: "" }, examples: [], ...overrides };
}
function doc(text: string) {
  return { file: "notes.md", text };
}
function manifestFor(docEntry: Record<string, unknown>) {
  return sources({ docs: [doc("- A line.")], manifest: { docs: [{ file: "notes.md", ...docEntry }] } });
}

describe("deriveYears and normaliseTitle", () => {
  it("reduces dates to years", () => {
    assert.equal(deriveYears("Sep 2023 - May 2025"), "2023 – 2025");
    assert.equal(deriveYears("Feb 2019 - Nov 2019"), "2019");
    assert.equal(deriveYears("Jan 2025 – present"), "2025 – Present");
    assert.equal(deriveYears("2018"), "2018");
  });

  it("replaces dash separators but keeps hyphenated words", () => {
    assert.equal(normaliseTitle("Full-Stack Engineer - Quillmere"), "Full-Stack Engineer, Quillmere");
    assert.equal(normaliseTitle("Engineer — Quillmere"), "Engineer, Quillmere");
    assert.equal(normaliseTitle("Engineer—Quillmere"), "Engineer, Quillmere");
  });
});

describe("packFromSources", () => {
  it("gives every master entry a stable id and scope", () => {
    const pack = packFromSources(sources());
    const scopes = Object.fromEntries(Object.values(pack.facts).map((f) => [f.id, f.scope]));
    assert.deepEqual(scopes, {
      sum0: "global",
      "e0.blurb": "role:e0",
      "e0.s0.h": "project:e0.s0",
      "e0.s0.b0": "project:e0.s0",
      "e0.s0.b1": "project:e0.s0",
      "e0.s1.h": "project:e0.s1",
      "e0.s1.b0": "project:e0.s1",
      "e0.s1.b1": "project:e0.s1",
      "e1.blurb": "role:e1",
      "e1.b0": "role:e1",
      "e1.b1": "role:e1",
      "e1.b2": "role:e1",
      "e2.b0": "role:e2",
      "p0.b0": "side:p0",
      sk0: "global",
      sk1: "global",
      ed0: "global",
      ct0: "global",
    });
    assert.equal(pack.roles[1].title, "Software Engineer, Bramblewick Health");
    assert.equal(pack.roles[0].years, "2023 – Present");
    assert.deepEqual(pack.roles[1].factIds, ["e1.blurb", "e1.b0", "e1.b1", "e1.b2"]);
    assert.deepEqual(pack.skills[1].items, ["React", "Node.js", "PostgreSQL", "Docker", "AWS (S3, Lambda)"]);
  });

  it("carries role and subrole notes to their facts", () => {
    const pack = packFromSources(sources());
    assert.equal(pack.facts["e0.blurb"].note, "Lead with this role.");
    assert.equal(pack.facts["e0.s0.b0"].note, "Lead with this role.\nOnly when the JD asks for AI work.");
    assert.equal(pack.facts["e1.b0"].note, undefined);
  });

  it("turns doc lines into global facts numbered by file line, with their heading trail", () => {
    const pack = packFromSources(sources({ docs: [doc("# Top\n\n## Inner\n1. Ran 3 trials.\n---\n<!-- hidden\nnote -->\nPlain line.")] }));
    const facts = Object.values(pack.facts).filter((f) => f.id.startsWith("d."));
    assert.deepEqual(
      facts.map((f) => [f.id, f.text, f.section, f.scope]),
      [
        ["d.notes.1", "Top", undefined, "global"],
        ["d.notes.3", "Inner", "Top", "global"],
        ["d.notes.4", "Ran 3 trials.", "Top > Inner", "global"],
        ["d.notes.8", "Plain line.", "Top > Inner", "global"],
      ]
    );
  });

  it("keeps avoid sections out of the facts until a heading of the same or higher level", () => {
    const text = [
      "# Notes",
      "## Don’t say",
      '- "zero downtime" or “ran the whole show”',
      '- the word "guru"',
      "### Reasons",
      "- It was never measured.",
      "## Work",
      "- Shipped it.",
    ].join("\n");
    const pack = packFromSources(sources({ docs: [doc(text)] }));
    assert.deepEqual(Object.keys(pack.facts).filter((id) => id.startsWith("d.")), ["d.notes.1", "d.notes.7", "d.notes.8"]);
    assert.equal(pack.guides.avoid.length, 3);
    const claims = pack.banned.filter((b) => b.kind === "claim");
    assert.equal(claims.length, 2);
    assert.ok(new RegExp(claims[0].pattern, "i").test("Zero  downtime deploys"));
    assert.ok(new RegExp(claims[1].pattern, "i").test("I ran the whole show."));
  });

  it("does not turn a stray 'never say' line or an unmarked avoid heading into facts", () => {
    const text = '- Never say "saved the company".\n**Claims to avoid**\n- Ran 900 sites.\n# Next\n- Ran 9 sites.';
    const pack = packFromSources(sources({ docs: [doc(text)] }));
    assert.deepEqual(
      Object.values(pack.facts).filter((f) => f.kind === "doc").map((f) => f.text),
      ["Next", "Ran 9 sites."]
    );
    assert.equal(pack.guides.avoid.length, 2);
  });

  it("rejects manifest entries that point nowhere", () => {
    const bad: PackSources[] = [
      sources({ manifest: { docs: [{ file: "missing.md" }] } }),
      manifestFor({ scope: "project:e0.s9" }),
      manifestFor({ scope: "role:nobody" }),
      manifestFor({ supersedes: ["e9"] }),
      manifestFor({ slug: "has space" }),
      sources({ manifest: { referenceExample: "none" } }),
      sources({ manifest: { bannedClaims: [{ pattern: "(", reason: "broken" }] } }),
      sources({ manifest: { clientName: ["typo of clientNames"] } }),
    ];
    for (const input of bad) assert.throws(() => packFromSources(input), ServiceError);
  });

  it("matches a supersedes prefix on whole ids", () => {
    const many = structuredClone(master) as { experience: { bullets?: string[] }[] };
    many.experience[1].bullets = Array.from({ length: 11 }, (_, i) => `Line ${i}`);
    const pack = packFromSources({ ...manifestFor({ supersedes: ["e1.b1"] }), master: many });
    assert.equal(pack.facts["e1.b1"], undefined);
    assert.ok(pack.facts["e1.b10"]);
  });

  it("rejects a malformed master without quoting it", () => {
    const broken = structuredClone(master) as { experience: { title: unknown }[] };
    broken.experience[1].title = 7;
    assert.throws(() => packFromSources(sources({ master: broken })), (error: unknown) => {
      assert.ok(error instanceof ServiceError);
      assert.match(error.message, /experience\[1\]\.title/);
      assert.doesNotMatch(error.message, /Quillmere|Bramblewick/);
      return true;
    });
  });
});

describe("loadPack", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("loads the fixture pack through its manifest", async () => {
    const pack = await loadPack(FIXTURE, { extractDocxText });
    assert.equal(pack.name, "Odette Marlowfen");
    // The project's master bullets are replaced by its fact file; the record and heading stay.
    assert.equal(pack.facts["e0.s0.b0"], undefined);
    assert.deepEqual(pack.roles[0].subroles[0].factIds, ["e0.s0.h"]);
    assert.equal(pack.facts["d.lan.5"].scope, "project:e0.s0");
    assert.equal(pack.facts["d.team-notes.3"].scope, "global");
    assert.ok(pack.banned.some((b) => b.kind === "client" && new RegExp(b.pattern, "i").test("for vossbridge mutual")));
    assert.ok(pack.banned.some((b) => b.reason === "She never held that title."));
    assert.ok(pack.guides.avoid.some((line) => line.includes("fast-moving world")));
    assert.match(pack.guides.story, /ticket queue/);
    assert.equal(pack.referenceExample, "birch");
    assert.deepEqual(
      pack.examples.map((e) => [e.name, e.cvText, e.letterText, Boolean(e.jdText)]),
      [["alder", "docx:true", "docx:true", true], ["birch", "docx:true", undefined, false]]
    );
  });

  it("treats every other markdown file as a global fact file without a manifest", async () => {
    dir = mkdtempSync(join(tmpdir(), "cv-pack-"));
    cpSync(FIXTURE, dir, { recursive: true });
    rmSync(join(dir, "pack.json"));
    const pack = await loadPack(dir, { extractDocxText });
    assert.equal(pack.facts["d.lantern-facts.5"].scope, "global");
    assert.ok(pack.facts["e0.s0.b0"]);
    assert.equal(Object.keys(pack.facts).some((id) => id.startsWith("d.career-story")), false);
  });

  it("fails with a safe message when a required file is missing or unreadable", async () => {
    dir = mkdtempSync(join(tmpdir(), "cv-pack-"));
    await assert.rejects(loadPack(dir, { extractDocxText }), /master_cv\.json/);
    cpSync(FIXTURE, dir, { recursive: true });
    writeFileSync(join(dir, "pack.json"), "{ secret");
    await assert.rejects(loadPack(dir, { extractDocxText }), (error: unknown) => {
      assert.ok(error instanceof ServiceError);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    });
  });
});
