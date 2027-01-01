import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRoleKinds } from "../../app/api/lib/cv-pipeline/role-kinds";

const FIXTURE = join(process.cwd(), "tests/fixtures/cv-pack/role-kinds");
const valid = JSON.parse(readFileSync(join(FIXTURE, "product-engineer.json"), "utf8")) as Record<string, unknown>;

describe("loadRoleKinds", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });
  function write(files: Record<string, unknown>): string {
    dir = mkdtempSync(join(tmpdir(), "role-kinds-"));
    for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(value));
    return dir;
  }

  it("loads the fixture", async () => {
    assert.deepEqual(await loadRoleKinds(FIXTURE), [valid]);
  });

  it("sorts by id, whatever the file names", async () => {
    const kinds = await loadRoleKinds(write({ "1.json": { ...valid, id: "b" }, "2.json": { ...valid, id: "a" } }));
    assert.deepEqual(kinds.map((k) => k.id), ["a", "b"]);
  });

  const broken: [string, Record<string, unknown>][] = [
    ["empty experience heading", { ...valid, experienceHeading: " " }],
    ["non-text additional heading", { ...valid, additionalExperienceHeading: false }],
    ["non-list link labels", { ...valid, contactLinkLabels: "Profile" }],
    ["blank link label", { ...valid, contactLinkLabels: [" "] }],
    ["missing label", { ...valid, label: undefined }],
    ["unknown section", { ...valid, omitSections: ["hobbies"] }],
    ["repeated section", { ...valid, sectionOrder: ["summary", "summary"] }],
    ["a section order without the summary, which prints all the same", { ...valid, omitSections: [], sectionOrder: ["experience", "skills", "education"] }],
    ["zero pages", { ...valid, maxCvPages: 0 }],
    ["word target as text", { ...valid, targetCvWords: "650" }],
  ];
  for (const [name, value] of broken) {
    it(`rejects ${name} and names the file`, async () => {
      await assert.rejects(loadRoleKinds(write({ "kind.json": value })), /kind\.json/);
    });
  }

  it("takes a section order without the summary when the kind leaves the summary out", async () => {
    const kinds = await loadRoleKinds(write({ "kind.json": { ...valid, omitSections: ["summary"], sectionOrder: ["experience", "skills", "education"] } }));
    assert.deepEqual(kinds[0].sectionOrder, ["experience", "skills", "education"]);
  });

  it("rejects duplicate ids, an empty folder and a missing folder", async () => {
    await assert.rejects(loadRoleKinds(write({ "1.json": valid, "2.json": valid })), /more than once/);
    rmSync(dir, { recursive: true });
    await assert.rejects(loadRoleKinds(write({})), /No role kinds/);
    await assert.rejects(loadRoleKinds(join(dir, "nope")), /No role kinds/);
  });
});
