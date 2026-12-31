import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCheckConfigDir, loadCheckConfig } from "../../app/api/lib/cv-pipeline/check-config";

const SHIPPED = join(process.cwd(), "config/cv");

describe("loadCheckConfig", () => {
  let dir = "";
  const savedDir = process.env.CV_CHECK_CONFIG_DIR;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
    if (savedDir === undefined) delete process.env.CV_CHECK_CONFIG_DIR;
    else process.env.CV_CHECK_CONFIG_DIR = savedDir;
  });
  function withFile(name: string, content: string): string {
    dir = mkdtempSync(join(tmpdir(), "check-config-"));
    cpSync(SHIPPED, dir, { recursive: true });
    writeFileSync(join(dir, name), content);
    return dir;
  }

  it("loads the shipped files", async () => {
    const config = await loadCheckConfig(SHIPPED);
    assert.ok(config.bannedPhrases.every((rule) => rule.kind === "phrase"));
    assert.deepEqual(
      config.qualifiers.hedges.classes.map((c) => c.id),
      ["approximate", "estimate", "upper_bound", "lower_bound"]
    );
  });

  it("reads the folder from the environment", () => {
    process.env.CV_CHECK_CONFIG_DIR = "/elsewhere";
    assert.equal(getCheckConfigDir(), "/elsewhere");
  });

  it("rejects bad JSON, a bad pattern and a missing list, naming the file", async () => {
    await assert.rejects(loadCheckConfig(withFile("absolutes.json", "{")), /absolutes\.json/);
    rmSync(dir, { recursive: true });
    await assert.rejects(
      loadCheckConfig(withFile("banned-phrases.json", '[{"id":"x","pattern":"(","reason":"r"}]')),
      /banned-phrases\.json/
    );
    rmSync(dir, { recursive: true });
    await assert.rejects(loadCheckConfig(withFile("exempt-terms.json", '{"exempt":[]}')), /exempt-terms\.json/);
  });
});
