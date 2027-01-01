import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";

const tsx = createRequire(resolve("package.json")).resolve("tsx");

/** A working folder holding the invented pack, as the script's cwd. Removed after the test. */
function workDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "eval-pipeline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of ["master_cv.json", "career_story.md", "writing_voice.md"]) {
    copyFileSync(resolve("tests/fixtures/cv-pack", file), join(dir, file));
  }
  return dir;
}

/** Runs the script in `dir` with no provider key and no JD file, so no run here can reach a model. */
function runEval(dir: string, name: string) {
  return spawnSync(process.execPath, ["--import", tsx, resolve("scripts/cv-eval-pipeline.ts"), "--name", name, "--set", "private-set.json"], {
    cwd: dir,
    env: {
      NODE_ENV: "test",
      TSX_TSCONFIG_PATH: resolve("tsconfig.json"),
      CV_PACK_DIR: dir,
      CV_ROLE_KINDS_DIR: resolve("config/cv/role-kinds"),
      CV_CHECK_CONFIG_DIR: resolve("config/cv"),
    },
    encoding: "utf8",
    timeout: 20_000,
  });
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
