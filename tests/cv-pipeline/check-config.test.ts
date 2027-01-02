import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCheckConfigDir, getCheckLimits, loadCheckConfig } from "../../app/api/lib/cv-pipeline/check-config";
import { ServiceError } from "../../app/api/lib/errors";

const SHIPPED = join(process.cwd(), "config/cv");

describe("loadCheckConfig", () => {
  let dir = "";
  const LIMIT_KEYS = ["CV_CHECK_MAX_PATTERN_CHARS", "CV_CHECK_MAX_TEXT_CHARS", "CV_CHECK_MAX_SOURCE_CHARS"];
  const saved = new Map(["CV_CHECK_CONFIG_DIR", ...LIMIT_KEYS].map((key) => [key, process.env[key]]));
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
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

  it("refuses qualifiers without the words that keep a line from being shortened", async () => {
    const shipped: Record<string, unknown> = JSON.parse(readFileSync(join(SHIPPED, "qualifiers.json"), "utf8"));
    for (const list of ["negations", "keptWords"]) {
      const rest = Object.fromEntries(Object.entries(shipped).filter(([name]) => name !== list));
      await assert.rejects(loadCheckConfig(withFile("qualifiers.json", JSON.stringify(rest))), new RegExp(`qualifiers\\.json ${list}`));
      rmSync(dir, { recursive: true });
    }
  });

  it("loads the known tools, the hedge abbreviations and the coordination words", async () => {
    const config = await loadCheckConfig(SHIPPED);
    for (const tool of ["Terraform", "Zendesk", "Salesforce", "Power BI", "Google Sheets"]) {
      assert.ok(config.terms.knownTools?.includes(tool), tool);
    }
    assert.ok((config.terms.knownTools ?? []).length >= 200);
    assert.deepEqual(config.qualifiers.hedges.abbreviations, ["est", "approx", "ca"]);
    for (const short of ["Dr", "Inc", "Ltd"]) assert.ok(config.terms.abbreviations?.includes(short), short);
    assert.ok(config.qualifiers.hedges.coordination?.joiners.includes("and"));
    assert.ok(config.qualifiers.hedges.precise?.includes("exactly"));
    assert.ok(config.qualifiers.hedges.coordination?.fillers.includes("another"));
    await assert.rejects(loadCheckConfig(withFile("known-tools.json", '["Terraform", 7]')), /known-tools\.json/);
    rmSync(dir, { recursive: true });
    await assert.rejects(loadCheckConfig(withFile("known-tools.json", '{"tools":[]}')), /known-tools\.json/);
  });

  it("loads the extra printable characters and refuses an entry that is not one character", async () => {
    const config = await loadCheckConfig(SHIPPED);
    for (const char of ["\u2019", "\u2013", "\u20AC", "\u00BD", "\u2122", "\u00A0"]) assert.ok(config.characters.includes(char), char);
    for (const bad of ['["ab"]', '[""]', "[7]", '{"allowed":[]}']) {
      await assert.rejects(loadCheckConfig(withFile("characters.json", bad)), /characters\.json/);
      rmSync(dir, { recursive: true });
    }
  });

  it("fills the limits from the environment, with defaults", async () => {
    for (const key of LIMIT_KEYS) delete process.env[key];
    assert.deepEqual(getCheckLimits(), { maxPatternChars: 1000, maxTextChars: 4000, maxSourceChars: 100000 });
    process.env.CV_CHECK_MAX_PATTERN_CHARS = "2000";
    process.env.CV_CHECK_MAX_TEXT_CHARS = "500";
    process.env.CV_CHECK_MAX_SOURCE_CHARS = "0";
    const config = await loadCheckConfig(SHIPPED);
    assert.deepEqual(config.limits, { maxPatternChars: 2000, maxTextChars: 500, maxSourceChars: 1 });
  });

  it("rejects an unsafe pattern in every pattern file, naming the file and entry but not the pattern", async () => {
    const nested = "(?:hush+\\s?)+$";
    const cases: [string, string][] = [
      ["banned-phrases.json", JSON.stringify([{ id: "bad_phrase", pattern: nested, reason: "r" }])],
      ["absolutes.json", JSON.stringify([{ id: "bad_absolute", pattern: "(hush)\\1" }])],
      [
        "conditional-topics.json",
        JSON.stringify([{ id: "bad_topic", label: "l", mention: "\\bok\\b", jobPattern: nested }]),
      ],
      [
        "conditional-topics.json",
        JSON.stringify([{ id: "bad_topic", label: "l", mention: "(hush*)*", jobPattern: "\\bok\\b" }]),
      ],
    ];
    for (const [file, content] of cases) {
      await assert.rejects(loadCheckConfig(withFile(file, content)), (error: unknown) => {
        assert.ok(error instanceof ServiceError);
        assert.ok(error.message.includes(file), error.message);
        assert.match(error.message, /bad_(?:phrase|absolute|topic)/);
        assert.doesNotMatch(error.message, /hush/);
        return true;
      });
      rmSync(dir, { recursive: true });
    }
  });

  it("rejects a pattern longer than the configured maximum", async () => {
    process.env.CV_CHECK_MAX_PATTERN_CHARS = "20";
    await assert.rejects(loadCheckConfig(SHIPPED), (error: unknown) => {
      assert.ok(error instanceof ServiceError);
      assert.match(error.message, /\.json entry "[a-z_]+"/);
      assert.match(error.message, /too long/);
      return true;
    });
  });
});
