import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";

it("reports only fixed codes for eval setup and case crashes, even when errors contain private paths", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "eval-pipeline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of ["master_cv.json", "career_story.md", "writing_voice.md"]) {
    copyFileSync(resolve("tests/fixtures/cv-pack", file), join(dir, file));
  }
  const tsx = createRequire(resolve("package.json")).resolve("tsx");
  const run = () => spawnSync(process.execPath, ["--import", tsx, resolve("scripts/cv-eval-pipeline.ts"), "--name", "trial", "--set", "private-set.json"], {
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
