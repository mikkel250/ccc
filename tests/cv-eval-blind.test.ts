import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Document, Packer, Paragraph } from "docx";
import JSZip from "jszip";
import { FAKE_PDF_HEADER, runEvalScript, writeFakeSoffice } from "./helpers/eval-script";

const SCRIPT = "scripts/cv-eval-blind.ts";
const PREPARE = ["prepare", "--left", "tmp/eval/alpha", "--right", "tmp/eval/beta", "--out", "tmp/eval/blind", "--set", "set.json"];
/** No renderer, whatever the machine has installed. */
const NO_RENDERER = { SOFFICE_BIN: "/nonexistent/soffice" };

type After = { after: (fn: () => void) => void };
type Side = "left" | "right";

function workDir(t: After): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "eval-blind-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A small invented document whose properties name the run that made it. */
function docx(text: string, source = "SOURCE"): Promise<Buffer> {
  return Packer.toBuffer(
    new Document({
      creator: `${source}-creator`,
      lastModifiedBy: `${source}-editor`,
      title: `${source}-title`,
      description: `${source}-description`,
      customProperties: [{ name: "generator", value: `${source}-generator` }],
      sections: [{ children: [new Paragraph(text)] }],
    })
  );
}

interface CaseFiles {
  letter?: boolean;
  /** What the run saved as the posting it used: the eval set's own unless given. `null`: none, as in an older run. */
  posting?: string | null;
}

const postingOf = (id: string): string => `Harbor posting for ${id}\n`;

async function writeCase(dir: string, run: string, id: string, files: CaseFiles = {}): Promise<void> {
  const caseDir = join(dir, "tmp/eval", run, id);
  mkdirSync(caseDir, { recursive: true });
  writeFileSync(join(caseDir, "cv.docx"), await docx(`Robin Example CV ${run} ${id}`, run));
  if (files.posting !== null) writeFileSync(join(caseDir, "posting.txt"), files.posting ?? postingOf(id));
  if (files.letter) {
    writeFileSync(join(caseDir, "letter.docx"), await docx(`Robin Example letter ${run} ${id}`, run));
    writeFileSync(join(caseDir, "letter.txt"), `Robin Example letter ${run} ${id}\n`);
  }
}

function writeSet(dir: string, ids: string[]): void {
  for (const id of ids) writeFileSync(join(dir, `${id}.txt`), postingOf(id));
  writeFileSync(join(dir, "set.json"), JSON.stringify(ids.map((id) => ({ id, jd: `${id}.txt` }))));
}

/** Two runs, `alpha` and `beta`, that both hold every case. */
async function twoRuns(dir: string, ids: string[], files: CaseFiles = {}): Promise<void> {
  writeSet(dir, ids);
  for (const id of ids) {
    await writeCase(dir, "alpha", id, files);
    await writeCase(dir, "beta", id, files);
  }
}

const fakeRenderer = (dir: string): Record<string, string> => ({ SOFFICE_BIN: writeFakeSoffice(dir) });

function blind(dir: string, args: string[], env: Record<string, string> = fakeRenderer(dir)) {
  return runEvalScript({ script: SCRIPT, args, cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: dir, ...env } });
}

/** Cases left out because a run has no CV for them. */
const NONE_SKIPPED = { onlyLeft: 0, onlyRight: 0, neither: 0 };

interface Key {
  skipped: typeof NONE_SKIPPED;
  cases: { id: string; letter: boolean; owner: { folder: string; A: Side; B: Side }; judge: { folder: string; first: Side; second: Side }[] }[];
}

const readKey = (dir: string): Key => JSON.parse(readFileSync(join(dir, "tmp/eval/blind/key.json"), "utf8"));
const runOf = (side: Side): string => (side === "left" ? "alpha" : "beta");
/** The owner's folder of a case, by what the key says. */
const ownerDirOf = (dir: string, id: string): string => join(dir, "tmp/eval/blind/owner", readKey(dir).cases.find((c) => c.id === id)!.owner.folder);
/** A folder name that says nothing about what is in it. */
const OPAQUE_ID = /^[0-9a-f]{16}$/;

/** Every file below `dir`, by its path from `dir`. */
function filesBelow(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort();
}

/** The document a PDF of the fake renderer was made from. */
async function renderedZip(path: string): Promise<JSZip> {
  const pdf = readFileSync(path);
  assert.equal(pdf.subarray(0, FAKE_PDF_HEADER.length).toString(), FAKE_PDF_HEADER);
  return JSZip.loadAsync(pdf.subarray(FAKE_PDF_HEADER.length));
}

async function archiveText(path: string): Promise<string> {
  const zip = await renderedZip(path);
  const parts = await Promise.all(Object.values(zip.files).filter((f) => !f.dir).map((f) => f.async("string")));
  return parts.join("\n");
}

describe("prepare", () => {
  const ids = ["harbor-clerk", "orchard-lead"];

  it("lays out the owner's pairs, the judge's two orders and a key that maps both back", async (t) => {
    const dir = workDir(t);
    await twoRuns(dir, ids);
    const done = blind(dir, PREPARE);
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.equal(
      done.stdout + done.stderr,
      "harbor-clerk: prepared letter=no\norchard-lead: prepared letter=no\ncases=2 skipped=0 (only left=0, only right=0, neither=0)\nrun folders without a saved posting: 0 of 4\n"
    );

    const out = join(dir, "tmp/eval/blind");
    assert.deepEqual(readdirSync(out).sort(), ["judge", "key.json", "owner"]);
    const key = readKey(dir);
    assert.deepEqual(key.cases.map((c) => c.id), ids);
    const ownerFolders = key.cases.map((c) => c.owner.folder);
    const folders = key.cases.flatMap((c) => c.judge.map((j) => j.folder)).sort();
    for (const folder of [...ownerFolders, ...folders]) assert.match(folder, OPAQUE_ID);
    assert.equal(new Set([...ownerFolders, ...folders]).size, 6, "no name is used twice");
    assert.deepEqual(filesBelow(join(out, "owner")), [
      "FORM.md",
      ...[...ownerFolders].sort().flatMap((folder) => [`${folder}/A.pdf`, `${folder}/B.pdf`, `${folder}/posting.txt`]),
    ].sort());
    assert.deepEqual(readdirSync(join(out, "judge")).sort(), ["INSTRUCTIONS.md", ...folders].sort());

    for (const c of key.cases) {
      assert.deepEqual([c.owner.A, c.owner.B].sort(), ["left", "right"]);
      assert.equal(readFileSync(join(ownerDirOf(dir, c.id), "posting.txt"), "utf8"), `Harbor posting for ${c.id}\n`);
      for (const name of ["A", "B"] as const) {
        const text = await archiveText(join(ownerDirOf(dir, c.id), `${name}.pdf`));
        assert.ok(text.includes(`CV ${runOf(c.owner[name])} ${c.id}`), `${c.id} ${name} is the side the key says`);
      }
      const [one, two] = c.judge;
      assert.deepEqual([two.first, two.second], [one.second, one.first], "the second folder swaps the order");
      for (const judged of c.judge) {
        const folder = join(out, "judge", judged.folder);
        assert.deepEqual(readdirSync(folder).sort(), ["first.txt", "posting.txt", "second.txt"]);
        assert.equal(readFileSync(join(folder, "first.txt"), "utf8"), `Robin Example CV ${runOf(judged.first)} ${c.id}`);
        assert.equal(readFileSync(join(folder, "second.txt"), "utf8"), `Robin Example CV ${runOf(judged.second)} ${c.id}`);
      }
    }

    const form = readFileSync(join(out, "owner/FORM.md"), "utf8");
    for (const folder of ownerFolders) assert.ok(form.includes(`## ${folder}\n`));
    assert.ok(!/alpha|beta|left|right|harbor|orchard/i.test(form));
    const instructions = readFileSync(join(out, "judge/INSTRUCTIONS.md"), "utf8");
    assert.ok(instructions.includes('"winner":"first|second|tie"'));
    assert.ok(!/alpha|beta|left|right|harbor|orchard/i.test(instructions));
  });

  it("removes document properties that could name the source before rendering", async (t) => {
    const dir = workDir(t);
    await twoRuns(dir, ["harbor-clerk"], { letter: true });
    assert.equal(blind(dir, PREPARE).status, 0);
    const owner = ownerDirOf(dir, "harbor-clerk");
    for (const file of ["A.pdf", "B.pdf", "A-letter.pdf", "B-letter.pdf"]) {
      const text = await archiveText(join(owner, file));
      assert.ok(!/(alpha|beta)-(creator|editor|title|description|generator)/.test(text), file);
    }
  });

  it("assigns sides and order at random and gives every folder a name of its own", async (t) => {
    const dir = workDir(t);
    const many = Array.from({ length: 24 }, (_, i) => `case${String(i).padStart(2, "0")}`);
    await twoRuns(dir, many);
    const again = [...PREPARE];
    again[again.indexOf("--out") + 1] = "tmp/eval/again";
    assert.equal(blind(dir, PREPARE).status, 0);
    assert.equal(blind(dir, again).status, 0);
    const { cases } = readKey(dir);
    assert.deepEqual(new Set(cases.map((c) => c.owner.A)), new Set(["left", "right"]));
    assert.deepEqual(new Set(cases.map((c) => c.judge[0].first)), new Set(["left", "right"]));

    const names = (out: string): string[] =>
      ["owner", "judge"].flatMap((reader) => readdirSync(join(dir, "tmp/eval", out, reader)).filter((name) => !name.endsWith(".md")));
    const both = [...names("blind"), ...names("again")];
    assert.equal(new Set(both).size, 144, "no name comes twice, in one comparison or across two");

    // A listing of the judge's folders says nothing about which two show the same case.
    const listed = readdirSync(join(dir, "tmp/eval/blind/judge")).sort();
    const neighbours = cases.filter(({ judge: [one, two] }) => Math.abs(listed.indexOf(one.folder) - listed.indexOf(two.folder)) === 1);
    assert.ok(neighbours.length < 12, `${neighbours.length} of 24 pairs are listed side by side`);
  });

  it("takes a case named like the owner's form", async (t) => {
    const dir = workDir(t);
    await twoRuns(dir, ["FORM.md"]);
    const done = blind(dir, PREPARE);
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.ok(existsSync(join(dir, "tmp/eval/blind/key.json")));
  });

  it("includes letters when both runs have one and leaves them out when only one does", async (t) => {
    const dir = workDir(t);
    writeSet(dir, ["both", "one"]);
    await writeCase(dir, "alpha", "both", { letter: true });
    await writeCase(dir, "beta", "both", { letter: true });
    await writeCase(dir, "alpha", "one", { letter: true });
    await writeCase(dir, "beta", "one");
    const done = blind(dir, PREPARE);
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.ok(done.stdout.startsWith("both: prepared letter=yes\none: prepared letter=no\n"));
    const out = join(dir, "tmp/eval/blind");
    assert.deepEqual(readdirSync(ownerDirOf(dir, "one")).sort(), ["A.pdf", "B.pdf", "posting.txt"]);
    assert.deepEqual(readdirSync(ownerDirOf(dir, "both")).sort(), ["A-letter.pdf", "A.pdf", "B-letter.pdf", "B.pdf", "posting.txt"]);
    const [both, one] = readKey(dir).cases;
    assert.deepEqual([both.letter, one.letter], [true, false]);
    assert.ok((await archiveText(join(ownerDirOf(dir, "both"), "A-letter.pdf"))).includes(`letter ${runOf(both.owner.A)} both`));
    for (const judged of both.judge) {
      const folder = join(out, "judge", judged.folder);
      assert.equal(readFileSync(join(folder, "first-letter.txt"), "utf8"), `Robin Example letter ${runOf(judged.first)} both`);
      assert.equal(readFileSync(join(folder, "second-letter.txt"), "utf8"), `Robin Example letter ${runOf(judged.second)} both`);
    }
    for (const judged of one.judge) {
      assert.deepEqual(readdirSync(join(out, "judge", judged.folder)).sort(), ["first.txt", "posting.txt", "second.txt"]);
    }
  });

  it("compares text letters as text when a run has no letter.docx", async (t) => {
    const dir = workDir(t);
    await twoRuns(dir, ["harbor-clerk"], { letter: true });
    unlinkSync(join(dir, "tmp/eval/beta/harbor-clerk/letter.docx"));
    assert.equal(blind(dir, PREPARE).status, 0);
    const owner = ownerDirOf(dir, "harbor-clerk");
    assert.deepEqual(readdirSync(owner).sort(), ["A-letter.txt", "A.pdf", "B-letter.txt", "B.pdf", "posting.txt"]);
    const [c] = readKey(dir).cases;
    for (const name of ["A", "B"] as const) {
      assert.equal(readFileSync(join(owner, `${name}-letter.txt`), "utf8"), `Robin Example letter ${runOf(c.owner[name])} harbor-clerk\n`);
    }
  });

  it("gives the owner and the judge the same text of a letter that a run holds in two forms", async (t) => {
    const dir = workDir(t);
    await twoRuns(dir, ["harbor-clerk"], { letter: true });
    // Left holds a .docx and an older .txt that says something else; right holds text only.
    writeFileSync(join(dir, "tmp/eval/alpha/harbor-clerk/letter.txt"), "An earlier draft\n");
    unlinkSync(join(dir, "tmp/eval/beta/harbor-clerk/letter.docx"));
    assert.equal(blind(dir, PREPARE).status, 0);
    const [c] = readKey(dir).cases;
    for (const judged of c.judge) {
      for (const [shown, side] of [["first", judged.first], ["second", judged.second]] as const) {
        const name = c.owner.A === side ? "A" : "B";
        const owner = readFileSync(join(ownerDirOf(dir, c.id), `${name}-letter.txt`), "utf8");
        assert.equal(readFileSync(join(dir, "tmp/eval/blind/judge", judged.folder, `${shown}-letter.txt`), "utf8"), owner);
      }
    }
  });

  it("takes only the cases both runs have and gives the rest as a count, without their names", async (t) => {
    const dir = workDir(t);
    writeSet(dir, ["harbor-clerk"]);
    await writeCase(dir, "alpha", "harbor-clerk");
    await writeCase(dir, "beta", "harbor-clerk");
    await writeCase(dir, "alpha", "PrivateClient-2027");
    mkdirSync(join(dir, "tmp/eval/beta/PrivateCrashed"));
    writeFileSync(join(dir, "tmp/eval/beta/summary.json"), "{}");
    const done = blind(dir, PREPARE);
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.equal(done.stdout + done.stderr, "harbor-clerk: prepared letter=no\ncases=1 skipped=2 (only left=1, only right=0, neither=1)\nrun folders without a saved posting: 0 of 2\n");
  });

  it("counts the cases only one run has a CV for by run, in the output, the key and the score", async (t) => {
    const dir = workDir(t);
    const ids = ["case-1", "case-2", "case-3", "case-4", "case-5"];
    await twoRuns(dir, ids);
    for (const id of ["case-3", "case-4", "case-5"]) unlinkSync(join(dir, "tmp/eval/beta", id, "cv.docx"));
    unlinkSync(join(dir, "tmp/eval/alpha/case-5/cv.docx"));
    unlinkSync(join(dir, "tmp/eval/alpha/case-2/cv.docx"));
    const done = blind(dir, PREPARE);
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.ok(done.stdout.includes("cases=1 skipped=4 (only left=2, only right=1, neither=1)\n"), done.stdout);
    const key = readKey(dir);
    assert.deepEqual(key.skipped, { onlyLeft: 2, onlyRight: 1, neither: 1 });
    writeFileSync(join(dir, "answers.jsonl"), key.cases[0].judge.map((j) => JSON.stringify({ folder: j.folder, winner: "tie", reason: "" })).join("\n"));
    const scored = blind(dir, ["score", "--dir", "tmp/eval/blind", "--answers", "answers.jsonl"]);
    assert.ok(scored.stdout.endsWith("skipped: only left=2, only right=1, neither=1\n"), scored.stdout + scored.stderr);
    const score = JSON.parse(readFileSync(join(dir, "tmp/eval/blind/score.json"), "utf8"));
    assert.deepEqual(score.skipped, key.skipped);
  });

  it("refuses a case when a run used another posting than the eval set has, and writes nothing", async (t) => {
    for (const run of ["alpha", "beta"]) {
      const dir = workDir(t);
      await twoRuns(dir, ["harbor-clerk", "orchard-lead"]);
      writeFileSync(join(dir, "tmp/eval", run, "orchard-lead/posting.txt"), "PRIVATE earlier posting\n");
      assert.equal(
        refused(dir, PREPARE, ["PRIVATE"]),
        `EVAL_FAILED: case orchard-lead: the ${run === "alpha" ? "left" : "right"} run used another posting than the eval set has; check --set\n`
      );
      assert.ok(!existsSync(join(dir, "tmp/eval/blind")));
    }
  });

  it("compares runs that saved no posting and says how many run folders have none", async (t) => {
    const dir = workDir(t);
    writeSet(dir, ["harbor-clerk", "orchard-lead"]);
    for (const id of ["harbor-clerk", "orchard-lead"]) await writeCase(dir, "alpha", id, { posting: null });
    await writeCase(dir, "beta", "harbor-clerk", { posting: null });
    await writeCase(dir, "beta", "orchard-lead");
    const done = blind(dir, PREPARE);
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.ok(done.stdout.endsWith("run folders without a saved posting: 3 of 4\n"), done.stdout);
  });

  it("counts the folders the set does not have instead of naming them", async (t) => {
    const dir = workDir(t);
    await twoRuns(dir, ["harbor-clerk"]);
    for (const run of ["alpha", "beta"]) await writeCase(dir, run, "PrivateClient-2027");
    assert.equal(
      refused(dir, PREPARE, ["PrivateClient"]),
      "EVAL_FAILED: 1 case folder(s) with a CV in both runs are not in the eval set; check --set\n"
    );
    assert.ok(!existsSync(join(dir, "tmp/eval/blind")));
  });

  const soffice = spawnSync("soffice", ["--version"], { stdio: "ignore" }).error === undefined;
  it("renders both documents to PDF without the source's document properties", { skip: soffice ? false : "soffice not on PATH", timeout: 120_000 }, async (t) => {
    const dir = workDir(t);
    await twoRuns(dir, ["harbor-clerk"]);
    const done = blind(dir, PREPARE, {});
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.ok(done.stdout.includes("cases=1 skipped=0 "));
    const owner = ownerDirOf(dir, "harbor-clerk");
    assert.deepEqual(readdirSync(owner).sort(), ["A.pdf", "B.pdf", "posting.txt"]);
    for (const file of ["A.pdf", "B.pdf"]) {
      const pdf = readFileSync(join(owner, file));
      assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
      const info = spawnSync("pdfinfo", [join(owner, file)], { encoding: "utf8" });
      if (!info.error) assert.ok(!/(alpha|beta)-/.test(info.stdout), file);
    }
  });

  /** Runs a refused `prepare` and asserts one printable line, no private text and no output folder. */
  function refused(dir: string, args: string[], secrets: string[] = [], env?: Record<string, string>): string {
    const result = blind(dir, args, env);
    const shown = result.stdout + result.stderr;
    assert.equal(result.status, 1, shown);
    assert.match(shown, /^EVAL_FAILED(: [^\n]*)?\n$/);
    for (const secret of [...secrets, dir]) assert.ok(!shown.includes(secret), shown);
    return shown;
  }

  it("stops and writes nothing when there is no renderer", async (t) => {
    const dir = workDir(t);
    await twoRuns(dir, ["harbor-clerk"]);
    assert.equal(refused(dir, PREPARE, [], NO_RENDERER), "EVAL_FAILED: no PDF renderer; install LibreOffice or set SOFFICE_BIN\n");
    assert.ok(!existsSync(join(dir, "tmp/eval/blind")));
  });

  it("stops and writes nothing when a later document cannot be rendered", async (t) => {
    const dir = workDir(t);
    await twoRuns(dir, ["harbor-clerk", "orchard-lead"]);
    const env = { SOFFICE_BIN: writeFakeSoffice(dir, { renders: 3 }) };
    assert.equal(refused(dir, PREPARE, [], env), "EVAL_FAILED: case orchard-lead: a document could not be rendered\n");
    assert.ok(!existsSync(join(dir, "tmp/eval/blind")));
  });

  it("refuses folders outside tmp/eval and an output folder that is already there", async (t) => {
    const dir = workDir(t);
    await twoRuns(dir, ["harbor-clerk"]);
    for (const flag of ["--left", "--right", "--out"]) {
      const args = [...PREPARE];
      for (const bad of ["tmp/elsewhere", "tmp/eval"]) {
        args[args.indexOf(flag) + 1] = bad;
        assert.ok(refused(dir, args).includes(flag));
      }
    }
    assert.ok(!existsSync(join(dir, "tmp/elsewhere")));
    mkdirSync(join(dir, "tmp/eval/blind"));
    assert.ok(refused(dir, PREPARE).includes("--out"));
    assert.deepEqual(readdirSync(join(dir, "tmp/eval/blind")), []);
  });

  it("takes only the repository's tmp/eval, whatever folder it is started in", async (t) => {
    const dir = workDir(t);
    await twoRuns(dir, ["harbor-clerk"]);
    const from = (args: string[]) => runEvalScript({ script: SCRIPT, args, cwd: dir, from: "scripts", env: { PATH: process.env.PATH ?? "", HOME: dir, ...fakeRenderer(dir) } });
    // The runs are really there below the starting folder, and git would see what is written beside them.
    blind(dir, ["unknown"]);
    for (const run of ["alpha", "beta"]) cpSync(join(dir, "tmp/eval", run), join(dir, "scripts/tmp/eval", run), { recursive: true });
    const refused = from([...PREPARE.slice(0, -1), "../set.json"]);
    assert.equal(refused.status, 1, refused.stdout);
    assert.match(refused.stderr, /must be inside tmp\/eval/);
    assert.ok(!existsSync(join(dir, "scripts/tmp/eval/blind")));
    // A posting's path is read from the starting folder, as every input path is.
    writeFileSync(join(dir, "set.json"), JSON.stringify([{ id: "harbor-clerk", jd: join(dir, "harbor-clerk.txt") }]));
    const done = from(PREPARE.map((arg) => (arg.startsWith("tmp/") || arg === "set.json" ? `../${arg}` : arg)));
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.ok(existsSync(join(dir, "tmp/eval/blind/key.json")));
  });

  it("refuses links on the way in or out and writes nothing through them", async (t) => {
    const dir = workDir(t);
    const outside = workDir(t);
    await twoRuns(dir, ["harbor-clerk"]);
    symlinkSync(outside, join(dir, "tmp/eval/blind"));
    refused(dir, PREPARE, [outside]);
    assert.deepEqual(readdirSync(outside), []);
    unlinkSync(join(dir, "tmp/eval/blind"));

    const cv = join(dir, "tmp/eval/alpha/harbor-clerk/cv.docx");
    writeFileSync(join(outside, "PRIVATE.docx"), readFileSync(cv));
    rmSync(cv);
    symlinkSync(join(outside, "PRIVATE.docx"), cv);
    refused(dir, PREPARE, ["PRIVATE"]);
    assert.ok(!existsSync(join(dir, "tmp/eval/blind")));
  });

  it("stops before writing anything when a document cannot be read or a case is not in the set", async (t) => {
    const dir = workDir(t);
    await twoRuns(dir, ["harbor-clerk", "orchard-lead"]);
    writeFileSync(join(dir, "tmp/eval/beta/orchard-lead/cv.docx"), "PRIVATE-TEXT, not an archive");
    assert.ok(refused(dir, PREPARE, ["PRIVATE"]).includes("orchard-lead"));
    assert.ok(!existsSync(join(dir, "tmp/eval/blind")));
    writeSet(dir, ["harbor-clerk"]);
    assert.match(refused(dir, PREPARE, ["orchard-lead"]), /not in the eval set/);
    assert.ok(!existsSync(join(dir, "tmp/eval/blind")));
  });

  it("refuses an unknown subcommand", (t) => {
    assert.match(refused(workDir(t), ["PRIVATE-WORD"], ["PRIVATE"]), /prepare or score/);
  });
});

describe("score", () => {
  const SCORE = ["score", "--dir", "tmp/eval/blind", "--answers", "answers.jsonl"];
  const judged = (id: string, first: Side, second: Side) => ({ folder: id, first, second });

  const SKIPPED = { onlyLeft: 1, onlyRight: 3, neither: 0 };

  /** A key as `prepare` writes it, with known orders. */
  function writeKey(dir: string): void {
    const cases = ["harbor-clerk", "orchard-lead", "quarry-hand"].map((id, i) => ({
      id,
      letter: false,
      owner: { A: "left", B: "right" },
      judge: [judged(`case-0${i + 1}-1`, "left", "right"), judged(`case-0${i + 1}-2`, "right", "left")],
    }));
    mkdirSync(join(dir, "tmp/eval/blind"), { recursive: true });
    writeFileSync(join(dir, "tmp/eval/blind/key.json"), JSON.stringify({ left: "a", right: "b", skipped: SKIPPED, cases }));
  }

  const answer = (folder: string, winner: string): string => JSON.stringify({ folder, winner, reason: "PRIVATE-REASON" });
  /** harbor: left in both orders; orchard: the first shown in both (a split); quarry: tie then right. */
  const ANSWERS = [
    answer("case-02-1", "first"),
    answer("case-01-1", "first"),
    answer("case-01-2", "second"),
    answer("case-02-2", "first"),
    answer("case-03-1", "tie"),
    answer("case-03-2", "first"),
  ];

  it("maps the answers through the key and prints case ids and counts only", (t) => {
    const dir = workDir(t);
    writeKey(dir);
    writeFileSync(join(dir, "answers.jsonl"), `${ANSWERS.join("\n")}\n\n`);
    const done = blind(dir, SCORE);
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.equal(
      done.stdout + done.stderr,
      "harbor-clerk: order1=left order2=left\n" +
        "orchard-lead: order1=left order2=right split\n" +
        "quarry-hand: order1=tie order2=right split\n" +
        "answers: left=3 right=2 tie=1\n" +
        "cases: left=1 right=0 tie=0 split=2\n" +
        "first-shown won: 4 of 6\n" +
        "skipped: only left=1, only right=3, neither=0\n"
    );
    const score: unknown = JSON.parse(readFileSync(join(dir, "tmp/eval/blind/score.json"), "utf8"));
    assert.deepEqual(score, {
      cases: [
        { id: "harbor-clerk", order1: "left", order2: "left", split: false },
        { id: "orchard-lead", order1: "left", order2: "right", split: true },
        { id: "quarry-hand", order1: "tie", order2: "right", split: true },
      ],
      answers: { left: 3, right: 2, tie: 1 },
      agreed: { left: 1, right: 0, tie: 0, split: 2 },
      firstShownWon: 4,
      skipped: SKIPPED,
    });
  });

  // `result` is what the judge says in both orders, whichever side the first folder shows first.
  for (const result of ["right", "tie"] as const) {
    for (const start of ["left", "right"] as const) {
      it(`counts an agreed ${result} when the first folder shows ${start} first`, (t) => {
        const dir = workDir(t);
        const other: Side = start === "left" ? "right" : "left";
        const judge = [judged("one", start, other), judged("two", other, start)];
        mkdirSync(join(dir, "tmp/eval/blind"), { recursive: true });
        writeFileSync(join(dir, "tmp/eval/blind/key.json"), JSON.stringify({ skipped: NONE_SKIPPED, cases: [{ id: "harbor-clerk", judge }] }));
        const winner = (first: Side): string => (result === "tie" ? "tie" : first === result ? "first" : "second");
        writeFileSync(join(dir, "answers.jsonl"), judge.map((j) => answer(j.folder, winner(j.first))).join("\n"));
        const done = blind(dir, SCORE);
        assert.equal(done.status, 0, done.stdout + done.stderr);
        const score: unknown = JSON.parse(readFileSync(join(dir, "tmp/eval/blind/score.json"), "utf8"));
        assert.deepEqual(score, {
          cases: [{ id: "harbor-clerk", order1: result, order2: result, split: false }],
          answers: { left: 0, right: 0, tie: 0, [result]: 2 },
          agreed: { left: 0, right: 0, tie: 0, split: 0, [result]: 1 },
          firstShownWon: result === "tie" ? 0 : 1,
          skipped: NONE_SKIPPED,
        });
      });
    }
  }

  const BAD: [string, string[]][] = [
    ["a folder is missing", ANSWERS.slice(1)],
    ["a folder comes twice", [...ANSWERS, ANSWERS[0]]],
    ["a folder is unknown", [...ANSWERS.slice(1), answer("PRIVATE-FOLDER", "tie")]],
    ["a winner is unknown", [...ANSWERS.slice(1), answer("case-02-1", "PRIVATE-WINNER")]],
    ["a line is not JSON", [...ANSWERS.slice(1), "PRIVATE-PROSE"]],
    ["a line is not an object", [...ANSWERS.slice(1), '["PRIVATE"]']],
    ["a winner is given twice", [...ANSWERS.slice(1), '{"folder":"case-02-1","winner":"first","winner":"second","reason":""}']],
    ["a folder is given twice in one line", [...ANSWERS.slice(1), '{"folder":"case-01-1","f\\u006flder":"case-02-1","winner":"tie","reason":""}']],
    ["a reason is missing", [...ANSWERS.slice(1), '{"folder":"case-02-1","winner":"tie"}']],
    ["a line has another field", [...ANSWERS.slice(1), '{"folder":"case-02-1","winner":"tie","reason":"","PRIVATE":1}']],
  ];
  for (const [what, lines] of BAD) {
    it(`refuses the answers and writes no score when ${what}`, (t) => {
      const dir = workDir(t);
      writeKey(dir);
      writeFileSync(join(dir, "answers.jsonl"), lines.join("\n"));
      const refused = blind(dir, SCORE);
      const shown = refused.stdout + refused.stderr;
      assert.equal(refused.status, 1, shown);
      assert.match(shown, /^EVAL_FAILED: [^\n]*answer[^\n]*\n$/);
      assert.ok(!shown.includes("PRIVATE"), shown);
      assert.ok(!existsSync(join(dir, "tmp/eval/blind/score.json")));
    });
  }

  it("refuses a dir outside tmp/eval, a broken key and a score that is already there", (t) => {
    const dir = workDir(t);
    writeKey(dir);
    writeFileSync(join(dir, "answers.jsonl"), ANSWERS.join("\n"));
    const run = (args: string[]) => {
      const result = blind(dir, args);
      assert.equal(result.status, 1, result.stdout);
      assert.ok(!(result.stdout + result.stderr).includes("PRIVATE"));
      return result.stderr;
    };
    assert.match(run(["score", "--dir", ".", "--answers", "answers.jsonl"]), /--dir/);
    writeFileSync(join(dir, "tmp/eval/blind/score.json"), "EARLIER");
    assert.match(run(SCORE), /score is already there/);
    assert.equal(readFileSync(join(dir, "tmp/eval/blind/score.json"), "utf8"), "EARLIER");
    rmSync(join(dir, "tmp/eval/blind/score.json"));
    writeFileSync(join(dir, "tmp/eval/blind/key.json"), '{"cases":[{"id":"PRIVATE ID","judge":[]}]}');
    assert.match(run(SCORE), /key/);
  });

  const pair = (id: string, ...orders: [Side, Side][]) => ({ id, judge: orders.map(([first, second], i) => judged(`${id}-${i}`, first, second)) });
  const INVALID_KEYS: [string, ReturnType<typeof pair>[]][] = [
    ["both folders show the same side first", [pair("harbor", ["left", "right"], ["left", "right"])]],
    ["a folder shows one side twice", [pair("harbor", ["left", "left"], ["right", "right"])]],
    ["the second folder does not swap the first", [pair("harbor", ["left", "right"], ["right", "left"]), pair("orchard", ["left", "right"], ["right", "right"])]],
    ["a case has one folder", [pair("harbor", ["left", "right"])]],
    ["two cases have one id", [pair("harbor", ["left", "right"], ["right", "left"]), { ...pair("quarry", ["left", "right"], ["right", "left"]), id: "harbor" }]],
    ["two case ids differ only in letter case", [pair("harbor", ["left", "right"], ["right", "left"]), { ...pair("quarry", ["left", "right"], ["right", "left"]), id: "Harbor" }]],
    ["two folders differ only in letter case", [pair("harbor", ["left", "right"], ["right", "left"]), { ...pair("HARBOR", ["left", "right"], ["right", "left"]), id: "quarry" }]],
  ];
  for (const [what, cases] of INVALID_KEYS) {
    it(`refuses a key in which ${what}`, (t) => {
      const dir = workDir(t);
      mkdirSync(join(dir, "tmp/eval/blind"), { recursive: true });
      writeFileSync(join(dir, "tmp/eval/blind/key.json"), JSON.stringify({ skipped: NONE_SKIPPED, cases }));
      const answers = cases.flatMap((c) => c.judge.map((j) => answer(j.folder, "first")));
      writeFileSync(join(dir, "answers.jsonl"), answers.join("\n"));
      const refused = blind(dir, SCORE);
      assert.equal(refused.status, 1, refused.stdout);
      assert.equal(refused.stderr, "EVAL_FAILED: key.json is not one this script wrote; check --dir\n");
      assert.ok(!existsSync(join(dir, "tmp/eval/blind/score.json")));
    });
  }

  const GOOD_CASE = pair("harbor", ["left", "right"], ["right", "left"]);
  const INVALID_KEY_TEXTS: [string, string][] = [
    ["a member comes twice", JSON.stringify({ skipped: NONE_SKIPPED, cases: [GOOD_CASE] }).replace('"first":"left"', '"first":"right","first":"left"')],
    ["no skipped counts are given", JSON.stringify({ cases: [GOOD_CASE] })],
    ["a skipped count is missing", JSON.stringify({ skipped: { onlyLeft: 0, onlyRight: 0 }, cases: [GOOD_CASE] })],
    ["a skipped count is below zero", JSON.stringify({ skipped: { ...NONE_SKIPPED, onlyLeft: -1 }, cases: [GOOD_CASE] })],
    ["a skipped count is text", JSON.stringify({ skipped: { ...NONE_SKIPPED, neither: "PRIVATE" }, cases: [GOOD_CASE] })],
  ];
  for (const [what, key] of INVALID_KEY_TEXTS) {
    it(`refuses a key in which ${what}`, (t) => {
      const dir = workDir(t);
      mkdirSync(join(dir, "tmp/eval/blind"), { recursive: true });
      writeFileSync(join(dir, "tmp/eval/blind/key.json"), key);
      writeFileSync(join(dir, "answers.jsonl"), GOOD_CASE.judge.map((j) => answer(j.folder, "first")).join("\n"));
      const refused = blind(dir, SCORE);
      assert.equal(refused.status, 1, refused.stdout);
      assert.equal(refused.stderr, "EVAL_FAILED: key.json is not one this script wrote; check --dir\n");
      assert.ok(!existsSync(join(dir, "tmp/eval/blind/score.json")));
    });
  }

  it("refuses the answers given to another comparison", async (t) => {
    const dir = workDir(t);
    await twoRuns(dir, ["harbor-clerk"]);
    assert.equal(blind(dir, PREPARE).status, 0);
    const [earlier] = readKey(dir).cases;
    writeFileSync(join(dir, "answers.jsonl"), earlier.judge.map((j) => answer(j.folder, "first")).join("\n"));
    rmSync(join(dir, "tmp/eval/blind"), { recursive: true });
    assert.equal(blind(dir, PREPARE).status, 0);
    const refused = blind(dir, SCORE);
    assert.equal(refused.status, 1, refused.stdout);
    assert.match(refused.stderr, /^EVAL_FAILED: answers line 1 names no folder of this comparison\n$/);
    assert.ok(!existsSync(join(dir, "tmp/eval/blind/score.json")));
  });

  it("scores what prepare wrote", async (t) => {
    const dir = workDir(t);
    await twoRuns(dir, ["harbor-clerk"]);
    assert.equal(blind(dir, PREPARE).status, 0);
    const [c] = readKey(dir).cases;
    // The judge prefers whatever the left run made, wherever it is shown.
    writeFileSync(join(dir, "answers.jsonl"), c.judge.map((j) => answer(j.folder, j.first === "left" ? "first" : "second")).join("\n"));
    const done = blind(dir, SCORE);
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.equal(done.stdout, "harbor-clerk: order1=left order2=left\nanswers: left=2 right=0 tie=0\ncases: left=1 right=0 tie=0 split=0\nfirst-shown won: 1 of 2\nskipped: only left=0, only right=0, neither=0\n");
  });
});
