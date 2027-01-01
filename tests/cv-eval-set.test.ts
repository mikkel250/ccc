import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  argValue,
  caseConsoleLine,
  caseOutputDir,
  EvalSetupError,
  isSafePathComponent,
  makeCaseDir,
  makeRunDir,
  parseEvalSet,
  planRunOutput,
  positiveIntegerArg,
  refuseLinkedOutputPath,
  refuseUnknownExamples,
  runCases,
  writeNewFile,
  writeSummary,
} from "../scripts/cv-eval-set";

const set = (...entries: unknown[]): string => JSON.stringify(entries);

/** Asserts a refusal that is safe to print: the fixed error type, and a message holding none of `secrets`. */
function refuses(run: () => unknown, secrets: string[]): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof EvalSetupError, "a refusal is the error type whose message may be printed");
    for (const secret of secrets) assert.ok(!error.message.includes(secret), "the message names no text from the set");
    return true;
  });
}

describe("isSafePathComponent", () => {
  it("takes one plain name and nothing that could leave its folder", () => {
    for (const name of ["trial", "trial-2", "a.b_c", "7days"]) assert.equal(isSafePathComponent(name), true, name);
    for (const name of ["", ".", "..", ".hidden", "-flag", "_x", "a/b", "a\\b", "../up", "a b", " a", "a\n", "caf\u00e9"]) {
      assert.equal(isSafePathComponent(name), false, JSON.stringify(name));
    }
  });
});

describe("caseOutputDir", () => {
  const run = resolve("tmp/eval/trial");

  it("gives the folder of a case directly under the run's folder", () => {
    assert.equal(caseOutputDir(run, "harbor-clerk"), resolve(run, "harbor-clerk"));
  });

  it("refuses an id that would resolve anywhere else", () => {
    for (const id of ["../other", "..", ".", "a/b", "/abs", ""]) refuses(() => caseOutputDir(run, id), id === "" ? [] : [id]);
  });
});

describe("where a run writes", () => {
  /** A real folder (no link on the way to it) to run in, and one outside it where nothing may be written. */
  function folders(t: { after: (fn: () => void) => void }): { base: string; outside: string } {
    const made = [mkdtempSync(join(tmpdir(), "eval-set-")), mkdtempSync(join(tmpdir(), "eval-set-outside-"))];
    t.after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
    const [base, outside] = made.map((dir) => realpathSync(dir));
    return { base, outside };
  }
  const cases = parseEvalSet(set({ id: "sample", jd: "a.txt" }));
  const refusal = (error: unknown): boolean => error instanceof EvalSetupError && error.message.endsWith("use a new --name");

  it("makes the run's folder and a case folder, and writes new files into them", (t) => {
    const { base } = folders(t);
    const run = join(base, "tmp/eval/trial");
    assert.deepEqual([...planRunOutput(run, cases, "--name")], [["sample", join(run, "sample")]]);
    assert.deepEqual(readdirSync(base), [], "planning creates nothing");
    makeRunDir(run, "--name");
    const dir = makeCaseDir(run, "sample", "--name");
    writeNewFile(dir, "result.json", "{}", "--name");
    writeSummary(run, { cases: [] }, "--name");
    assert.deepEqual(readdirSync(run).sort(), ["sample", "summary.json"]);
    assert.equal(readFileSync(join(dir, "result.json"), "utf8"), "{}");
  });

  it("refuses a link or a file at any step of the path, before anything is made", (t) => {
    const plants: ((base: string, outside: string) => void)[] = [
      (base, outside) => symlinkSync(outside, join(base, "tmp")),
      (base, outside) => {
        mkdirSync(join(base, "tmp"));
        symlinkSync(outside, join(base, "tmp/eval"));
      },
      (base, outside) => {
        mkdirSync(join(base, "tmp/eval"), { recursive: true });
        symlinkSync(outside, join(base, "tmp/eval/trial"));
      },
      (base, outside) => {
        mkdirSync(join(base, "tmp/eval"), { recursive: true });
        symlinkSync(join(outside, "later"), join(base, "tmp/eval/trial"));
      },
      (base) => {
        mkdirSync(join(base, "tmp/eval"), { recursive: true });
        writeFileSync(join(base, "tmp/eval/trial"), "a file");
      },
      (base, outside) => {
        mkdirSync(join(base, "tmp/eval/trial"), { recursive: true });
        symlinkSync(outside, join(base, "tmp/eval/trial/sample"));
      },
      (base, outside) => {
        mkdirSync(join(base, "tmp/eval/trial"), { recursive: true });
        symlinkSync(join(outside, "later.json"), join(base, "tmp/eval/trial/summary.json"));
      },
      (base) => mkdirSync(join(base, "tmp/eval/trial/summary.json"), { recursive: true }),
    ];
    for (const [position, plant] of plants.entries()) {
      const { base, outside } = folders(t);
      plant(base, outside);
      const run = join(base, "tmp/eval/trial");
      assert.throws(() => planRunOutput(run, cases, "--name"), refusal, `plant ${position}`);
      assert.deepEqual(readdirSync(outside), [], `plant ${position}`);
    }
  });

  it("refuses a path that reaches its folder through a link above the working folder's own", (t) => {
    const { base, outside } = folders(t);
    symlinkSync(outside, join(base, "alias"));
    // Not inside the working folder: every step from the root down is looked at.
    assert.throws(() => refuseLinkedOutputPath(join(base, "alias/run"), "--name"), refusal);
    assert.doesNotThrow(() => refuseLinkedOutputPath(join(outside, "run"), "--name"));
  });

  it("writes nothing through a link that appears after the run was planned", (t) => {
    const { base, outside } = folders(t);
    const run = join(base, "tmp/eval/trial");
    planRunOutput(run, cases, "--name");
    makeRunDir(run, "--name");

    // A link where the case folder goes.
    symlinkSync(outside, join(run, "sample"));
    assert.throws(() => makeCaseDir(run, "sample", "--name"));
    unlinkSync(join(run, "sample"));

    // A link where a file goes, to a file that is there and to one that is not.
    const dir = makeCaseDir(run, "sample", "--name");
    writeSummary(run, { cases: ["earlier"] }, "--name");
    writeFileSync(join(outside, "kept.json"), "KEPT");
    symlinkSync(join(outside, "kept.json"), join(dir, "result.json"));
    symlinkSync(join(outside, "later.json"), join(dir, "steps.json"));
    assert.throws(() => writeNewFile(dir, "result.json", "PRIVATE", "--name"));
    assert.throws(() => writeNewFile(dir, "steps.json", "PRIVATE", "--name"));

    // A summary that became a link (to a file, to a folder, to nothing) is dropped and written in the run's folder.
    for (const target of [join(outside, "kept.json"), outside, join(outside, "later.json")]) {
      unlinkSync(join(run, "summary.json"));
      symlinkSync(target, join(run, "summary.json"));
      writeSummary(run, { cases: [] }, "--name");
      assert.ok(lstatSync(join(run, "summary.json")).isFile());
      assert.equal(readFileSync(join(run, "summary.json"), "utf8"), JSON.stringify({ cases: [] }, null, 2));
    }

    // The run's folder itself swapped for a link.
    rmSync(run, { recursive: true });
    symlinkSync(outside, run);
    assert.throws(() => writeSummary(run, { cases: [] }, "--name"), refusal);
    assert.throws(() => writeNewFile(join(run, "sample"), "result.json", "PRIVATE", "--name"), refusal);
    assert.throws(() => makeCaseDir(run, "sample", "--name"), refusal);
    assert.throws(() => makeRunDir(run, "--name"), refusal);

    assert.deepEqual(readdirSync(outside), ["kept.json"], "nothing was added outside");
    assert.equal(readFileSync(join(outside, "kept.json"), "utf8"), "KEPT");
  });

  it("does not write over a file that is already there, and takes only a plain file name", (t) => {
    const { base } = folders(t);
    const run = join(base, "tmp/eval/trial");
    makeRunDir(run, "--name");
    const dir = makeCaseDir(run, "sample", "--name");
    writeNewFile(dir, "result.json", "FIRST", "--name");
    assert.throws(() => writeNewFile(dir, "result.json", "SECOND", "--name"));
    assert.equal(readFileSync(join(dir, "result.json"), "utf8"), "FIRST");
    for (const name of ["../summary.json", "a/b.json", "..", ""]) assert.throws(() => writeNewFile(dir, name, "x", "--name"), EvalSetupError, name);
    assert.deepEqual(readdirSync(run), ["sample"]);
  });
});

describe("parseEvalSet", () => {
  it("reads a case, trims the names it withholds and defaults the rest", () => {
    assert.deepEqual(parseEvalSet(set({ id: "harbor-clerk", jd: "jds/harbor.txt", excludeExamples: [" alder ", "birch"] }, { id: "ferry.2", jd: "jds/ferry.txt" })), [
      { id: "harbor-clerk", jd: "jds/harbor.txt", baselineMode: "strict", excludeExamples: ["alder", "birch"] },
      { id: "ferry.2", jd: "jds/ferry.txt", baselineMode: "strict", excludeExamples: [] },
    ]);
  });

  it("refuses an id that is not one safe path component, without repeating it", () => {
    for (const id of ["../../../PRIVATE-OUT", "..", ".", "PRIVATE/OUT", ".PRIVATE", "PRIVATE OUT"]) {
      refuses(() => parseEvalSet(set({ id, jd: "jds/harbor.txt" })), [id, "PRIVATE"]);
    }
  });

  it("refuses two cases with one id, whatever the letter case, because they would share a folder", () => {
    refuses(() => parseEvalSet(set({ id: "PRIVATE-CASE", jd: "a.txt" }, { id: "other", jd: "b.txt" }, { id: "PRIVATE-CASE", jd: "c.txt" })), ["PRIVATE"]);
    refuses(() => parseEvalSet(set({ id: "Private-Case", jd: "a.txt" }, { id: "private-case", jd: "b.txt" })), ["rivate"]);
  });

  it("refuses a list of withheld examples it cannot use, instead of withholding nothing", () => {
    for (const excludeExamples of ["PRIVATE-EXAMPLE", ["PRIVATE-EXAMPLE", ""], ["PRIVATE-EXAMPLE", "  "], ["PRIVATE-EXAMPLE", 7], [["PRIVATE-EXAMPLE"]], { name: "PRIVATE-EXAMPLE" }, null, 7, true]) {
      refuses(() => parseEvalSet(set({ id: "harbor-clerk", jd: "jds/harbor.txt", excludeExamples })), ["PRIVATE"]);
    }
  });

  it("refuses a set that is not a list of cases with an id and a posting", () => {
    refuses(() => parseEvalSet(JSON.stringify({ id: "harbor-clerk" })), ["harbor"]);
    refuses(() => parseEvalSet(set("harbor-clerk")), ["harbor"]);
    refuses(() => parseEvalSet(set({ id: "harbor-clerk" })), ["harbor"]);
    refuses(() => parseEvalSet(set({ jd: "jds/PRIVATE.txt" })), ["PRIVATE"]);
  });
});

describe("caseConsoleLine", () => {
  it("shows the id, status, codes and counts of a case, and never the example it used", () => {
    const row = {
      id: "harbor-clerk",
      status: "needs_review",
      roleKind: "software-engineering",
      exampleUsed: "PRIVATE-EXAMPLE",
      errors: ["number_untraced@cv.e0.b1"],
      warnings: 2,
      pages: { cv: 2, letter: 1 },
      wallMs: 61_400,
      promptTokens: 1200,
      completionTokens: 340,
      estCostUsd: 0.1234,
    };
    const line = caseConsoleLine(row);
    assert.equal(line, "harbor-clerk: needs_review kind=software-engineering cv=2p letter=1p errors=[number_untraced@cv.e0.b1] warnings=2 61s 1200+340 tokens $0.12");
    assert.ok(!line.includes("PRIVATE-EXAMPLE"));
  });
});

describe("argValue", () => {
  it("gives the value after a flag, and nothing for a flag that is not there", () => {
    assert.equal(argValue("--only", ["node", "script", "--only", "harbor-clerk"]), "harbor-clerk");
    assert.equal(argValue("--only", ["node", "script", "--name", "trial"]), undefined);
  });

  it("refuses a flag with no value after it, instead of running as if the flag were absent", () => {
    refuses(() => argValue("--only", ["node", "script", "--name", "trial", "--only"]), []);
    refuses(() => argValue("--only", ["node", "script", "--only", "--parallel", "2"]), []);
  });
});

describe("positiveIntegerArg", () => {
  const argv = (value: string): string[] => ["node", "script", "--parallel", value];

  it("reads a whole number of 1 or more, and falls back when the flag is absent", () => {
    assert.equal(positiveIntegerArg("--parallel", 1, argv("3")), 3);
    assert.equal(positiveIntegerArg("--parallel", 1, ["node", "script"]), 1);
  });

  it("refuses anything else instead of reading it as 1", () => {
    for (const value of ["abc", "0", "-1", "1.5", "2x", " 2", "1e2"]) refuses(() => positiveIntegerArg("--parallel", 1, argv(value)), []);
  });
});

describe("refuseUnknownExamples", () => {
  const withholding = (...excludeExamples: string[]) => parseEvalSet(set({ id: "harbor-clerk", jd: "jds/harbor.txt", excludeExamples }));

  it("passes when every withheld name is a loaded example, whatever the letter case", () => {
    refuseUnknownExamples(withholding("Alder", "birch"), ["alder", "Birch", "cedar"]);
    refuseUnknownExamples(withholding(), []);
  });

  it("refuses a withheld name that matches no loaded example, without repeating it", () => {
    refuses(() => refuseUnknownExamples(withholding("alder", "PRIVATE-EXAMPLE"), ["alder"]), ["PRIVATE"]);
    refuses(() => refuseUnknownExamples(withholding("PRIVATE-EXAMPLE"), []), ["PRIVATE"]);
  });
});

describe("runCases", () => {
  const cases = parseEvalSet(set({ id: "a", jd: "a.txt" }, { id: "b", jd: "b.txt" }, { id: "c", jd: "c.txt" }));

  it("runs every case, at most `parallel` at a time", async () => {
    const started: string[] = [];
    let running = 0;
    let most = 0;
    await runCases(cases, 2, new AbortController().signal, async (evalCase) => {
      started.push(evalCase.id);
      most = Math.max(most, (running += 1));
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
    });
    assert.deepEqual(started.sort(), ["a", "b", "c"]);
    assert.equal(most, 2);
  });

  it("takes no further case once the run is interrupted", async () => {
    const controller = new AbortController();
    const started: string[] = [];
    await runCases(cases, 1, controller.signal, async (evalCase) => {
      started.push(evalCase.id);
      controller.abort();
    });
    assert.deepEqual(started, ["a"]);
  });

  it("keeps going after a case that throws, and reports it", async () => {
    const crashed: string[] = [];
    const finished: string[] = [];
    await runCases(cases, 1, new AbortController().signal, async (evalCase) => {
      if (evalCase.id === "a") throw new Error("PRIVATE path");
      finished.push(evalCase.id);
    }, (evalCase) => crashed.push(evalCase.id));
    assert.deepEqual([crashed, finished], [["a"], ["b", "c"]]);
  });
});
