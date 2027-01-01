import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { caseConsoleLine, caseOutputDir, EvalSetupError, isSafePathComponent, parseEvalSet } from "../scripts/cv-eval-set";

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
