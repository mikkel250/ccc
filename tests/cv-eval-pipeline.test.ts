import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { interruptEvalScript, runEvalScript } from "./helpers/eval-script";
import { isAlive, modelRuns, setScenario, setUpFakeCli, tearDownFakeCli, waitUntil } from "./helpers/fake-cli";

const SCRIPT = "scripts/cv-eval-pipeline.ts";

/** A working folder holding the invented pack, as the script's cwd. Removed after the test. */
function workDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "eval-pipeline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of ["master_cv.json", "career_story.md", "writing_voice.md"]) {
    copyFileSync(resolve("tests/fixtures/cv-pack", file), join(dir, file));
  }
  return dir;
}

/** The config folders of the repo, and `dir` as the pack. */
function packEnv(dir: string): Record<string, string> {
  return { CV_PACK_DIR: dir, CV_ROLE_KINDS_DIR: resolve("config/cv/role-kinds"), CV_CHECK_CONFIG_DIR: resolve("config/cv") };
}

/** Runs the script in `dir` with no provider key and no JD file, so no run here can reach a model. */
function runEval(dir: string, name: string, extraArgs: string[] = [], env: Record<string, string> = packEnv(dir)) {
  return runEvalScript({ script: SCRIPT, args: ["--name", name, "--set", "private-set.json", ...extraArgs], cwd: dir, env });
}

it("refuses a run name that is not one safe path component, and writes nothing", (t) => {
  const dir = workDir(t);
  writeFileSync(join(dir, "private-set.json"), JSON.stringify([{ id: "sample", jd: "private-jd.txt" }]));
  for (const name of ["..", ".", ".hidden"]) {
    const refused = runEval(dir, name);
    assert.equal(refused.status, 1, name);
    assert.ok((refused.stdout + refused.stderr).startsWith("EVAL_FAILED"), name);
    assert.ok(!existsSync(join(dir, "tmp")), `${name}: nothing is written, inside tmp/eval or outside it`);
  }
});

it("refuses a case id that would leave the run's folder, and writes nothing", (t) => {
  const dir = workDir(t);
  writeFileSync(join(dir, "private-set.json"), JSON.stringify([{ id: "../../../PRIVATE-OUT", jd: "private-jd.txt" }]));
  const refused = runEval(dir, "trial");
  assert.equal(refused.status, 1);
  const shown = refused.stdout + refused.stderr;
  assert.ok(shown.startsWith("EVAL_FAILED") && !shown.includes("PRIVATE"), "the refusal does not repeat the id");
  assert.ok(!existsSync(join(dir, "PRIVATE-OUT")) && !existsSync(join(dir, "tmp")));
});

it("stops the whole run before any case starts when one case already has a folder, and leaves that folder alone", (t) => {
  const dir = workDir(t);
  writeFileSync(join(dir, "private-set.json"), JSON.stringify([{ id: "fresh", jd: "private-jd.txt" }, { id: "sample", jd: "private-jd.txt" }]));
  const earlier = join(dir, "tmp/eval/trial/sample");
  mkdirSync(earlier, { recursive: true });
  writeFileSync(join(earlier, "result.json"), "EARLIER-RUN");
  const refused = runEval(dir, "trial");
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout + refused.stderr, "EVAL_FAILED: a case of this run already has an output folder; use a new --name\n");
  assert.deepEqual(readdirSync(earlier), ["result.json"], "nothing is added beside the earlier documents");
  assert.equal(readFileSync(join(earlier, "result.json"), "utf8"), "EARLIER-RUN");
  assert.deepEqual(readdirSync(join(dir, "tmp/eval/trial")), ["sample"], "no other case ran and no summary was written");
});

it("reports only fixed codes for eval setup and case crashes, even when errors contain private paths", (t) => {
  const dir = workDir(t);
  const run = () => runEval(dir, "trial");
  // Neither failure reaches a provider: the set, then its JD, is missing.
  const setup = run();
  assert.equal(setup.status, 1);
  assert.equal(setup.stdout + setup.stderr, "EVAL_FAILED\n");
  writeFileSync(join(dir, "private-set.json"), JSON.stringify([{ id: "sample", jd: "private-jd.txt" }]));
  const crashed = run();
  assert.equal(crashed.status, 0, crashed.stderr);
  assert.equal(crashed.stdout + crashed.stderr, "sample: CRASHED\n");
  assert.equal(readFileSync(join(dir, "tmp/eval/trial/sample/crash.txt"), "utf8"), "CRASHED\n");
});

it("refuses a case that withholds an example the pack does not have, before anything is written", (t) => {
  const dir = workDir(t);
  writeFileSync(join(dir, "private-set.json"), JSON.stringify([{ id: "sample", jd: "private-jd.txt", excludeExamples: ["PRIVATE-EXAMPLE"] }]));
  const refused = runEval(dir, "trial");
  assert.equal(refused.status, 1);
  const shown = refused.stdout + refused.stderr;
  assert.ok(shown.startsWith("EVAL_FAILED: ") && !shown.includes("PRIVATE"), shown);
  assert.ok(!existsSync(join(dir, "tmp")), "no folder is made for a run that is refused");
});

it("refuses a flag with no value and a --parallel that is no count, and starts no case", (t) => {
  const dir = workDir(t);
  writeFileSync(join(dir, "private-set.json"), JSON.stringify([{ id: "sample", jd: "private-jd.txt" }]));
  for (const extraArgs of [["--only"], ["--only", "--parallel", "2"], ["--parallel", "abc"], ["--parallel", "0"]]) {
    const refused = runEval(dir, "trial", extraArgs);
    assert.equal(refused.status, 1, extraArgs.join(" "));
    assert.ok((refused.stdout + refused.stderr).startsWith("EVAL_FAILED: --"), extraArgs.join(" "));
    assert.ok(!existsSync(join(dir, "tmp")), extraArgs.join(" "));
  }
});

it("reads a blank CV_PACK_DIR as the default pack folder, not as the working folder", (t) => {
  const dir = workDir(t);
  writeFileSync(join(dir, "private-set.json"), JSON.stringify([{ id: "sample", jd: "private-jd.txt" }]));
  // The pack files are in the working folder; the default folder does not exist there, so nothing can load.
  for (const blank of ["", " "]) {
    const refused = runEval(dir, "trial", [], { ...packEnv(dir), CV_PACK_DIR: blank });
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout + refused.stderr, "EVAL_FAILED\n");
    assert.ok(!existsSync(join(dir, "tmp")));
  }
});

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  it(`stops the model run, takes no further case and still writes the summary on ${signal}`, { timeout: 40_000 }, async (t) => {
    const dir = workDir(t);
    const { workDir: cliDir, bin } = setUpFakeCli();
    t.after(tearDownFakeCli);
    setScenario("hang");
    mkdirSync(join(cliDir, "home"));
    writeFileSync(join(dir, "posting.txt"), "Harbor office clerk. Keeps the berth ledger and answers the radio.");
    writeFileSync(join(dir, "private-set.json"), JSON.stringify([{ id: "first", jd: "posting.txt" }, { id: "second", jd: "posting.txt" }]));
    const models = Object.fromEntries(["PLAN", "WRITE", "REVIEW", "REVISE", "VERIFY"].map((step) => [`CV_PIPELINE_${step}_MODELS`, "cli/claude/opus"]));
    const stopped = await interruptEvalScript(
      {
        script: SCRIPT,
        args: ["--name", "trial", "--set", "private-set.json"],
        cwd: dir,
        env: { ...packEnv(dir), ...models, HOME: join(cliDir, "home"), PATH: process.env.PATH ?? "", CLI_PROVIDERS_ENABLED: "true", CLI_CLAUDE_BIN: bin, CLI_KILL_GRACE_MS: "200" },
      },
      signal
    );
    assert.notEqual(stopped.code, 0, "an interrupted run does not end as a finished one");
    // Before these two lines the model layer logs the configured model and that its call was aborted.
    const [caseLine, lastLine] = stopped.output.trimEnd().split("\n").slice(-2);
    assert.match(caseLine, /^first: FAILED 503 \(\d+ ms\)$/);
    assert.equal(lastLine, "EVAL_INTERRUPTED");
    assert.ok(!stopped.output.includes("second"), "the second case is never mentioned");
    const [run, ...more] = modelRuns();
    assert.deepEqual(more, [], "no second model run was started");
    await waitUntil(() => !isAlive(run.pid), "the CLI to be gone", 3_000);
    const summary: unknown = JSON.parse(readFileSync(join(dir, "tmp/eval/trial/summary.json"), "utf8"));
    assert.ok(typeof summary === "object" && summary !== null && "cases" in summary && "interrupted" in summary);
    assert.equal(summary.interrupted, true);
    assert.ok(Array.isArray(summary.cases));
    assert.deepEqual(summary.cases.map((row: { id: string; ok: boolean }) => [row.id, row.ok]), [["first", false]]);
    assert.deepEqual(readdirSync(join(dir, "tmp/eval/trial")).sort(), ["first", "summary.json"], "the second case never started");
  });
}
