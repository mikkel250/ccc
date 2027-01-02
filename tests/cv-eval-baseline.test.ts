import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { interruptEvalScript, runEvalScript } from "./helpers/eval-script";
import { isAlive, modelRuns, setScenario, setUpFakeCli, tearDownFakeCli, waitUntil } from "./helpers/fake-cli";

const SCRIPT = "scripts/cv-eval-baseline.ts";

/** A working folder that is also the pack folder, holding an invented career record. Removed after the test. */
function workDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "PRIVATE-eval-baseline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(resolve("tests/fixtures/curated-cv-valid.json"), join(dir, "master_cv.json"));
  return dir;
}

/** `dir` as the pack, and the repo's schema for the career record (the script does not run in the repo). */
function baselineEnv(dir: string): Record<string, string> {
  return { CV_PACK_DIR: dir, CV_SCHEMA_PATH: resolve("references/json-curator/master-cv.schema.json") };
}

/** Runs the script in `dir` with no provider key, so no run here can reach a model. */
function runBaseline(dir: string, extraArgs: string[] = []) {
  return runEvalScript({ script: SCRIPT, args: ["--set", "private-set.json", ...extraArgs], cwd: dir, env: baselineEnv(dir) });
}

function cases(dir: string): unknown {
  const summary: unknown = JSON.parse(readFileSync(join(dir, "tmp/eval/baseline/summary.json"), "utf8"));
  assert.ok(typeof summary === "object" && summary !== null && "cases" in summary);
  return summary.cases;
}

it("shows a fixed word when the run cannot start, never the path or text of the error", (t) => {
  const dir = workDir(t);
  // The set is missing: the error names its private path.
  const noSet = runBaseline(dir);
  assert.equal(noSet.status, 1);
  assert.equal(noSet.stdout + noSet.stderr, "EVAL_FAILED\n");
  // The career record is not JSON: the error quotes it.
  writeFileSync(join(dir, "private-set.json"), JSON.stringify([{ id: "sample", jd: "PRIVATE-jd.txt" }]));
  writeFileSync(join(dir, "master_cv.json"), "PRIVATE-RECORD is not JSON");
  const badRecord = runBaseline(dir);
  assert.equal(badRecord.status, 1);
  assert.equal(badRecord.stdout + badRecord.stderr, "EVAL_FAILED\n");
  // The career record is JSON the single-call tailor refuses: a fixed sentence, none of the record.
  writeFileSync(join(dir, "master_cv.json"), JSON.stringify({ name: "PRIVATE-NAME" }));
  const refusedRecord = runBaseline(dir);
  assert.equal(refusedRecord.status, 1);
  assert.equal(refusedRecord.stdout + refusedRecord.stderr, "EVAL_FAILED: the career record could not be loaded for the single-call tailor\n");
  assert.ok(!existsSync(join(dir, "tmp")));
});

it("keeps going after a case that crashes, shows only its id and still writes the summary", (t) => {
  const dir = workDir(t);
  // Neither case reaches a model: its posting is missing.
  writeFileSync(join(dir, "private-set.json"), JSON.stringify([{ id: "first", jd: "PRIVATE-a.txt" }, { id: "second", jd: "PRIVATE-b.txt" }]));
  const run = runBaseline(dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout + run.stderr, "first: CRASHED\nsecond: CRASHED\n");
  assert.deepEqual(cases(dir), [{ id: "first", ok: false, crashed: true }, { id: "second", ok: false, crashed: true }]);
});

it("stops before any case starts when one case already has a folder, and leaves that folder alone", (t) => {
  const dir = workDir(t);
  writeFileSync(join(dir, "private-set.json"), JSON.stringify([{ id: "fresh", jd: "PRIVATE-a.txt" }, { id: "sample", jd: "PRIVATE-b.txt" }]));
  const earlier = join(dir, "tmp/eval/baseline/sample");
  mkdirSync(earlier, { recursive: true });
  writeFileSync(join(earlier, "curated.json"), "EARLIER-RUN");
  const refused = runBaseline(dir);
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout + refused.stderr, "EVAL_FAILED: a case of this run already has an output folder; use a new --out\n");
  assert.equal(readFileSync(join(earlier, "curated.json"), "utf8"), "EARLIER-RUN");
  assert.deepEqual(readdirSync(join(dir, "tmp/eval/baseline")), ["sample"], "no other case ran and no summary was written");
});

it("refuses the run and writes nothing anywhere when a step of the output path is a link", (t) => {
  const plants: ((dir: string, outside: string) => string[])[] = [
    (dir, outside) => {
      symlinkSync(outside, join(dir, "tmp"));
      return [];
    },
    (dir, outside) => {
      mkdirSync(join(dir, "tmp/eval"), { recursive: true });
      symlinkSync(outside, join(dir, "tmp/eval/baseline"));
      return [];
    },
    (dir, outside) => {
      mkdirSync(join(dir, "tmp/eval/baseline"), { recursive: true });
      writeFileSync(join(outside, "kept.json"), "KEPT");
      symlinkSync(join(outside, "kept.json"), join(dir, "tmp/eval/baseline/summary.json"));
      return [];
    },
    // The same, with the folder named by --out.
    (dir, outside) => {
      mkdirSync(join(dir, "tmp/eval"), { recursive: true });
      symlinkSync(outside, join(dir, "tmp/eval/elsewhere"));
      return ["--out", "tmp/eval/elsewhere/run"];
    },
    (dir, outside) => {
      mkdirSync(join(dir, "tmp/eval"), { recursive: true });
      symlinkSync(outside, join(dir, "tmp/eval/elsewhere"));
      return ["--out", "tmp/eval/elsewhere"];
    },
  ];
  for (const [position, plant] of plants.entries()) {
    const dir = workDir(t);
    const outside = mkdtempSync(join(tmpdir(), "eval-outside-"));
    t.after(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(dir, "private-set.json"), JSON.stringify([{ id: "sample", jd: "PRIVATE-jd.txt" }]));
    const extraArgs = plant(dir, outside);
    const before = readdirSync(outside);
    // Left to run, the case would crash on its missing posting and the summary would be written.
    const refused = runBaseline(dir, extraArgs);
    assert.equal(refused.status, 1, `plant ${position}`);
    assert.match(refused.stdout + refused.stderr, /^EVAL_FAILED: [^\n]*use a new --out\n$/, `plant ${position}`);
    assert.deepEqual(readdirSync(outside), before, `plant ${position}: nothing is added outside the working folder`);
    if (before.includes("kept.json")) assert.equal(readFileSync(join(outside, "kept.json"), "utf8"), "KEPT");
  }
});

it("writes nowhere but below tmp/eval, which git ignores", (t) => {
  const dir = workDir(t);
  writeFileSync(join(dir, "private-set.json"), JSON.stringify([{ id: "sample", jd: "PRIVATE-jd.txt" }]));
  for (const out of ["docs/trial", "tmp/eval", "tmp/eval/../trial", "..", join(tmpdir(), "eval-elsewhere")]) {
    const refused = runBaseline(dir, ["--out", out]);
    assert.equal(refused.status, 1, out);
    assert.equal(refused.stdout + refused.stderr, "EVAL_FAILED: the output folder must be inside tmp/eval, which git ignores; use a new --out\n", out);
  }
  assert.deepEqual(["docs", "tmp"].filter((name) => existsSync(join(dir, name))), []);
});

it("anchors tmp/eval to the repository, not to the folder it is started in", (t) => {
  const dir = workDir(t);
  writeFileSync(join(dir, "private-set.json"), JSON.stringify([{ id: "sample", jd: "PRIVATE-jd.txt" }]));
  const fromScripts = (...args: string[]) =>
    runEvalScript({ script: SCRIPT, args: ["--set", "../private-set.json", ...args], cwd: dir, from: "scripts", env: baselineEnv(dir) });
  const refused = fromScripts("--out", "tmp/eval/trial");
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /must be inside tmp\/eval/);
  assert.ok(!existsSync(join(dir, "scripts/tmp")));
  fromScripts();
  assert.ok(existsSync(join(dir, "tmp/eval/baseline/summary.json")), "the default folder is the repository's");
  assert.ok(!existsSync(join(dir, "scripts/tmp")));
});

it("refuses a flag with no value, and starts no case", (t) => {
  const dir = workDir(t);
  writeFileSync(join(dir, "private-set.json"), JSON.stringify([{ id: "sample", jd: "PRIVATE-jd.txt" }]));
  const refused = runBaseline(dir, ["--only"]);
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout + refused.stderr, "EVAL_FAILED: --only needs a value\n");
  assert.ok(!existsSync(join(dir, "tmp")));
});

it("stops the model run, takes no further case and still writes the summary on SIGINT", { timeout: 40_000 }, async (t) => {
  const dir = workDir(t);
  const { workDir: cliDir, bin } = setUpFakeCli();
  t.after(tearDownFakeCli);
  setScenario("hang");
  mkdirSync(join(cliDir, "home"));
  writeFileSync(join(dir, "posting.txt"), "Harbor office clerk. Keeps the berth ledger and answers the radio.");
  writeFileSync(join(dir, "private-set.json"), JSON.stringify([{ id: "first", jd: "posting.txt" }, { id: "second", jd: "posting.txt" }]));
  const stopped = await interruptEvalScript(
    {
      script: SCRIPT,
      args: ["--set", "private-set.json"],
      cwd: dir,
      env: { ...baselineEnv(dir), TAILOR_MODEL: "cli/claude/opus", HOME: join(cliDir, "home"), PATH: process.env.PATH ?? "", CLI_PROVIDERS_ENABLED: "true", CLI_CLAUDE_BIN: bin, CLI_KILL_GRACE_MS: "200" },
    },
    "SIGINT"
  );
  assert.notEqual(stopped.code, 0, "an interrupted run does not end as a finished one");
  assert.equal(stopped.output.trimEnd().split("\n").at(-1), "EVAL_INTERRUPTED");
  assert.ok(!stopped.output.includes("second") && !stopped.output.includes("PRIVATE"), "the second case and the folder's path are never shown");
  const [run, ...more] = modelRuns();
  assert.deepEqual(more, [], "no second model run was started");
  await waitUntil(() => !isAlive(run.pid), "the CLI to be gone", 3_000);
  const rows = cases(dir);
  assert.ok(Array.isArray(rows));
  assert.deepEqual(rows.map((row: { id: string; ok: boolean }) => [row.id, row.ok]), [["first", false]]);
  assert.deepEqual(readFileSync(join(dir, "tmp/eval/baseline/first/posting.txt")), readFileSync(join(dir, "posting.txt")), "the posting the case used is saved with it");
});
