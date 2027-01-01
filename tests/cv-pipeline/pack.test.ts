import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deriveYears,
  loadPack,
  normaliseTitle,
  packFromSources,
  type PackSources,
} from "../../app/api/lib/cv-pipeline/pack";
import { compilePattern } from "../../app/api/lib/cv-pipeline/text-signals";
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

  it("turns doc lines into global facts numbered by file position and line, with their heading trail", () => {
    const pack = packFromSources(sources({ docs: [doc("# Top\n\n## Inner\n1. Ran 3 trials.\n---\n<!-- hidden\nnote -->\nPlain line.")] }));
    const facts = Object.values(pack.facts).filter((f) => f.kind === "doc");
    assert.deepEqual(
      facts.map((f) => [f.id, f.text, f.section, f.scope]),
      [
        ["d1.1", "Top", undefined, "global"],
        ["d1.3", "Inner", "Top", "global"],
        ["d1.4", "Ran 3 trials.", "Top > Inner", "global"],
        ["d1.8", "Plain line.", "Top > Inner", "global"],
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
    assert.deepEqual(Object.keys(pack.facts).filter((id) => id.startsWith("d1.")), ["d1.1", "d1.7", "d1.8"]);
    assert.equal(pack.guides.avoid.length, 3);
    const claims = pack.banned.filter((b) => b.kind === "claim");
    assert.equal(claims.length, 3);
    assert.ok(compilePattern(claims[0].pattern).test("Zero  downtime deploys"));
    assert.ok(compilePattern(claims[1].pattern).test("I ran the whole show."));
    // A quoted single word is banned too, with its plain inflections, on word boundaries.
    for (const text of ["a guru of caching", "Gurus welcome", "GURU."]) {
      assert.ok(compilePattern(claims[2].pattern).test(text), text);
    }
    assert.equal(compilePattern(claims[2].pattern).test("the gurukul school"), false);
  });

  it("bans the inflections of a quoted single word and skips empty quotes", () => {
    const text = '## Don\'t say\n- "leverage", "synergy", "" and " . "';
    const claims = packFromSources(sources({ docs: [doc(text)] })).banned.filter((b) => b.kind === "claim");
    assert.equal(claims.length, 2);
    const [leverage, synergy] = claims.map((claim) => compilePattern(claim.pattern));
    for (const word of ["leverage", "leverages", "Leveraged", "leveraging"]) assert.ok(leverage.test(`We ${word} it`), word);
    for (const word of ["synergy", "synergies"]) assert.ok(synergy.test(`More ${word}.`), word);
    assert.equal(leverage.test("a leveraged-buyout"), true);
    assert.equal(leverage.test("cleverage"), false);
  });

  it("treats client names and quoted avoid phrases as literal text, never as patterns", () => {
    const text = '## Claims to avoid\n- "(a+)+$" and "x.y"';
    const pack = packFromSources(
      sources({ docs: [doc(text)], manifest: { clientNames: ["(b+)+$", "C++ Labs", ".*"] } })
    );
    const test = (index: number, value: string) => compilePattern(pack.banned[index].pattern).test(value);
    assert.deepEqual(pack.banned.map((rule) => rule.kind), ["client", "client", "client", "claim", "claim"]);
    assert.equal(test(0, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb!"), false);
    assert.equal(test(0, "for (b+)+$ only"), true);
    assert.equal(test(1, "built for C++ Labs"), true);
    assert.equal(test(1, "built for Cxx Labs"), false);
    assert.equal(test(2, "anything at all"), false);
    assert.equal(test(3, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!"), false);
    assert.equal(test(4, "xzy"), false);
    assert.equal(test(4, "see x.y here"), true);
  });

  it("puts one never-say line for each client name on the avoid list, and keeps those lines apart for the verifier", () => {
    const pack = packFromSources(
      sources({ docs: [doc('## Don\'t say\n- "guru"')], manifest: { clientNames: ["Vossbridge Mutual", "Vossbridge"] } })
    );
    assert.equal(pack.guides.privateNames.length, 2);
    assert.ok(pack.guides.privateNames[0].includes('"Vossbridge Mutual"'));
    assert.ok(pack.guides.privateNames[1].includes('"Vossbridge"'));
    for (const line of pack.guides.privateNames) {
      assert.match(line, /private client name/i);
      assert.ok(pack.guides.avoid.includes(line));
    }
    assert.equal(pack.guides.avoid.length, 3);
    assert.deepEqual(packFromSources(sources()).guides.privateNames, []);
  });

  describe("client names and quoted phrases match on letters and digits", () => {
    const rules = (clientNames: string[], quoted: string[] = []) =>
      packFromSources(
        sources({
          docs: [doc(`## Claims to avoid\n- ${quoted.map((phrase) => `"${phrase}"`).join(" and ")}`)],
          manifest: { clientNames },
        })
      ).banned.map((rule) => compilePattern(rule.pattern));

    it("ignores separators inside a client name long enough to be unmistakable", () => {
      const saved = process.env.CV_CHECK_MIN_SQUASHED_NAME_CHARS;
      try {
        delete process.env.CV_CHECK_MIN_SQUASHED_NAME_CHARS;
        const [long, short] = rules(["Vossbridge Mutual", "Ox Inc"]);
        for (const text of ["vossbridge/mutual", "VossbridgeMutual", "Voss bridge-Mutual"]) assert.ok(long.test(text), text);
        assert.equal(long.test("Vossbridge Mutuality"), false);
        assert.ok(short.test("for Ox, Inc."));
        assert.equal(short.test("OxInc"), false);
        process.env.CV_CHECK_MIN_SQUASHED_NAME_CHARS = "5";
        assert.ok(rules(["Ox Inc"])[0].test("OxInc"));
      } finally {
        if (saved === undefined) delete process.env.CV_CHECK_MIN_SQUASHED_NAME_CHARS;
        else process.env.CV_CHECK_MIN_SQUASHED_NAME_CHARS = saved;
      }
    });

    it("keeps the signs that make a quoted figure or name what it is", () => {
      const [percent, amount, language] = rules([], ["100% automated", "$90K saved", "C++ expert"]);
      assert.ok(percent.test("a 100% (automated) flow"));
      assert.equal(percent.test("100 automated tests"), false);
      assert.ok(amount.test("$90K, saved"));
      assert.equal(amount.test("90K saved searches"), false);
      assert.equal(language.test("C expert"), false);
    });
  });

  describe("quotes in an avoid section that recommend wording", () => {
    const quotes = (lines: string[], manifest?: unknown) => {
      const rules = packFromSources(sources({ docs: [doc(`## Claims to avoid\n${lines.join("\n")}`)], manifest })).banned;
      return (text: string) => rules.some((rule) => compilePattern(rule.pattern).test(text));
    };

    it("does not ban what a sentence says to use", () => {
      const lines = [
        '- "Worked at Glimmer." Say "Glimmer Labs (contract)".',
        '- "4-tier" for the final version, which had three. "Multi-tier" is always safe',
        '- "Zero downtime" for the cutover. Say "only a few minutes of downtime" for the first and "minimal downtime" for the second.',
      ];
      const banned = quotes(lines);
      for (const text of ["worked at Glimmer", "a 4-tier app", "zero downtime"]) assert.equal(banned(text), true, text);
      for (const text of ["Glimmer Labs (contract)", "a multi-tier app", "only a few minutes of downtime", "minimal downtime"]) {
        assert.equal(banned(text), false, text);
      }
    });

    it("reads every recommending shape", () => {
      const banned = quotes([
        '- Use "plain alpha". Write "plain beta". Prefer "plain gamma". Call it "plain delta".',
        '- "plain epsilon" is fine, "plain zeta" are also acceptable, and "plain eta" is ok.',
      ]);
      for (const word of ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta"]) assert.equal(banned(`plain ${word}`), false, word);
    });

    it("ends a recommendation at a semicolon and keeps explicit prohibitions", () => {
      const banned = quotes([
        '- Use "pilot"; do not say "fully deployed".',
        '- Use "prototype"; never claim "full rollout".',
        '- Say "limited trial", but do not claim "complete launch".',
        '- Avoid "finished"; use "in progress".',
      ]);
      for (const text of ["fully deployed", "full rollout", "complete launch", "finished"]) assert.ok(banned(text), text);
      for (const text of ["pilot", "prototype", "limited trial", "in progress"]) assert.equal(banned(text), false, text);
    });

    it("still bans a quote the sentence does not recommend", () => {
      const banned = quotes([
        '- Do not use "odd alpha". "odd beta" is not safe. "odd gamma" is never fine.',
        '- Say "plain one", not "odd delta". Use "plain two" instead of "odd epsilon".',
        '- Use of "odd zeta" is out. Say nothing about "odd eta".',
        '- "We shipped. Say odd theta" was a draft.',
      ]);
      for (const word of ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta"]) assert.equal(banned(`odd ${word}`), true, word);
      assert.equal(banned("We shipped. Say odd theta"), true);
      assert.equal(banned("plain one"), false);
      assert.equal(banned("plain two"), false);
    });

    it("never bans a phrase the manifest lists under notBanned, ignoring case", () => {
      const lines = ['- "Odd Alpha" and "odd beta" need care.'];
      const banned = quotes(lines, { notBanned: ["odd alpha"] });
      assert.equal(banned("odd alpha"), false);
      assert.equal(banned("odd beta"), true);
      assert.throws(() => quotes(lines, { notBanned: "odd alpha" }), ServiceError);
    });
  });

  it("ties a quoted phrase to the scope the manifest gives its file, and to no scope otherwise", () => {
    const pack = packFromSources(
      sources({
        docs: [
          { file: "a.md", text: '## Don\'t say\n- "one thing"' },
          { file: "b.md", text: '## Don\'t say\n- "two things"' },
          { file: "c.md", text: '## Don\'t say\n- "three things"' },
        ],
        guides: { voice: '## Don\'t say\n- "four things"', story: "" },
        manifest: {
          docs: [{ file: "a.md", scope: "role:e1" }, { file: "c.md", scope: "global" }],
          clientNames: ["Vossbridge Mutual"],
          bannedClaims: [{ pattern: "x", reason: "r" }],
        },
      })
    );
    assert.deepEqual(pack.banned.map((rule) => rule.scope), [undefined, undefined, "role:e1", undefined, undefined, undefined]);
  });

  it("never puts a file name into an id", () => {
    const pack = packFromSources(
      sources({
        docs: [
          { file: "vossbridge_mutual.md", text: "- A line.\n## Don't say\n- \"magic wand\"" },
          { file: "acme_notes.md", text: "- Another line." },
          { file: "zeta.md", text: "- Third line." },
        ],
        guides: { voice: '## Don\'t say\n- "top talent"', story: "" },
        manifest: { docs: [{ file: "zeta.md", slug: "z" }] },
      })
    );
    const docIds = Object.keys(pack.facts).filter((id) => id.startsWith("d"));
    // Position in sorted file order, 1-based; a declared slug wins.
    assert.deepEqual(docIds.sort(), ["d.z.1", "d1.1", "d2.1"]);
    assert.equal(pack.facts["d1.1"].text, "Another line.");
    assert.deepEqual(pack.banned.map((rule) => rule.id), ["avoid.d2.3.0", "avoid.guide-voice.2.0"]);
    for (const id of [...Object.keys(pack.facts), ...pack.banned.map((rule) => rule.id)]) {
      assert.doesNotMatch(id, /vossbridge|mutual|acme|notes|zeta/i);
    }
  });

  it("removes superseded skills, education, certifications and subroles from everything printable", () => {
    const pack = packFromSources(manifestFor({ supersedes: ["sk1", "ed0", "ct0", "e0.s0"] }));
    assert.deepEqual(pack.skills.map((group) => group.id), ["sk0"]);
    assert.deepEqual(pack.education, []);
    assert.deepEqual(pack.certifications, []);
    assert.deepEqual(pack.roles[0].subroles.map((sub) => sub.id), ["e0.s1"]);
    const text = JSON.stringify([pack.skills, pack.education, pack.certifications, pack.roles]);
    assert.doesNotMatch(text, /Docker|Eastmere Institute|Tidewater|Lantern/);
  });

  it("rejects a fact file tied to a project that was superseded away", () => {
    assert.throws(() => packFromSources(manifestFor({ scope: "project:e0.s0", supersedes: ["e0.s0"] })), ServiceError);
  });

  it("keeps a standalone semicolon-separated prohibition out of citable facts", () => {
    const text = 'Use "trial"; never claim "full deployment".';
    const pack = packFromSources(sources({ docs: [doc(text)] }));
    assert.deepEqual(pack.guides.avoid, [text]);
    assert.ok(pack.banned.some((rule) => compilePattern(rule.pattern).test("full deployment")));
    assert.ok(!Object.values(pack.facts).some((fact) => fact.text === text));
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
      sources({ docs: [doc("- A."), { file: "b.md", text: "- B." }], manifest: { docs: [{ file: "notes.md", slug: "x" }, { file: "b.md", slug: "x" }] } }),
      sources({ manifest: { referenceExample: "none" } }),
      sources({ manifest: { bannedClaims: [{ pattern: "(", reason: "broken" }] } }),
      sources({ manifest: { clientName: ["typo of clientNames"] } }),
    ];
    for (const input of bad) assert.throws(() => packFromSources(input), ServiceError);
  });

  it("rejects a fact file the manifest lists twice, so its scope cannot be lost to the first entry", () => {
    const listedTwice = (first: Record<string, unknown>, second: Record<string, unknown>): PackSources =>
      sources({ docs: [doc("- Ran 9 sites.")], manifest: { docs: [{ file: "notes.md", ...first }, { file: "notes.md", ...second }] } });
    // Unscoped first: the scoped entry was ignored and the facts could be used under any employer.
    assert.throws(() => packFromSources(listedTwice({}, { scope: "role:e1" })), (error: unknown) => {
      assert.ok(error instanceof ServiceError);
      assert.equal(error.message, "pack.json docs[1].file is already listed");
      return true;
    });
    assert.throws(() => packFromSources(listedTwice({ scope: "role:e1" }, { supersedes: ["e0"] })), ServiceError);
  });

  it("rejects an unsafe banned-claim pattern without running or quoting it", () => {
    const pattern = "(?:secret\\s*)+claim+$";
    const nested = "(secret+)+$";
    for (const unsafe of [nested, "(secret)\\1", "x".repeat(5000)]) {
      assert.throws(
        () => packFromSources(sources({ manifest: { bannedClaims: [{ pattern: unsafe, reason: "r" }] } })),
        (error: unknown) => {
          assert.ok(error instanceof ServiceError);
          assert.match(error.message, /bannedClaims\[0\]/);
          assert.doesNotMatch(error.message, /secret|xxxx/);
          return true;
        }
      );
    }
    assert.throws(() => packFromSources(sources({ manifest: { bannedClaims: [{ pattern, reason: "r" }] } })), ServiceError);
    assert.doesNotThrow(() => packFromSources(sources({ manifest: { bannedClaims: [{ pattern: "\\bsecret\\s+claims?\\b", reason: "r" }] } })));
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
    assert.equal(pack.facts["d2.3"].scope, "global");
    assert.equal(pack.facts["d2.3"].text, "Runs a weekly review with designers and support staff.");
    assert.ok(pack.banned.some((b) => b.kind === "claim" && compilePattern(b.pattern).test("a Revolutionary tool")));
    assert.ok(pack.banned.some((b) => b.kind === "client" && compilePattern(b.pattern).test("for vossbridge mutual")));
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
    assert.equal(pack.facts["d1.5"].scope, "global");
    assert.match(pack.facts["d1.5"].text, /^Lantern is a proof of concept/);
    assert.ok(pack.facts["e0.s0.b0"]);
    // The guides are not fact files: only the two fact files produce doc facts.
    const docFiles = new Set(Object.keys(pack.facts).filter((id) => /^d\d/.test(id)).map((id) => id.split(".")[0]));
    assert.deepEqual([...docFiles].sort(), ["d1", "d2"]);
    assert.equal(Object.values(pack.facts).some((fact) => /ticket queue|Plain sentences/.test(fact.text)), false);
  });

  it("hides the folder path and the cause when the pack cannot be read", async (t) => {
    if (process.getuid?.() === 0) return t.skip("root ignores folder permissions");
    dir = mkdtempSync(join(tmpdir(), "cv-pack-private-client-"));
    cpSync(FIXTURE, dir, { recursive: true });
    const folder = dir;
    // Files inside stay readable; listing the folder does not.
    chmodSync(folder, 0o300);
    try {
      await assert.rejects(loadPack(folder, { extractDocxText }), (error: unknown) => {
        assert.ok(error instanceof ServiceError);
        assert.equal(error.cause, undefined);
        assert.doesNotMatch(`${error.message}\n${error.stack ?? ""}`.split("\n    at ")[0], /private-client|cv-pack-/);
        return true;
      });
    } finally {
      chmodSync(folder, 0o700);
    }
    await assert.rejects(loadPack(join(folder, "missing-private-client"), { extractDocxText }), (error: unknown) => {
      assert.ok(error instanceof ServiceError);
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(error.message, /private-client|cv-pack-/);
      return true;
    });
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
