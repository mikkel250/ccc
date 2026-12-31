import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildCvDocx } from "../../app/api/lib/cv-pipeline/cv-docx";
import { docxToText } from "../../app/api/lib/cv-pipeline/docx-text";
import type { PrintableCv, PrintableRole } from "../../app/api/lib/cv-pipeline/printable";
import { findOrphans, inspectPdf, pdfToText, renderPdf } from "../../app/api/lib/cv-pipeline/render";

function onPath(command: string, flag: string): boolean {
  return spawnSync(command, [flag], { stdio: "ignore" }).error === undefined;
}

const binariesMissing =
  onPath("soffice", "--version") && onPath("pdfinfo", "-v") && onPath("pdftotext", "-v")
    ? false
    : "soffice or poppler not on PATH";

async function withEnv<T>(values: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const previous = Object.keys(values).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, values);
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function cvWith(summary: string, roles: PrintableRole[] = []): PrintableCv {
  return {
    name: "Robin Example",
    headline: "Head Gardener",
    contactLine: "Springfield, ST  |  robin@example.com",
    links: [],
    summary,
    sections: roles.length ? [{ kind: "experience", roles }] : [],
  };
}

function longRole(index: number): PrintableRole {
  return {
    title: `Gardener ${index}, Parkside Trust`,
    years: "2020",
    projects: [],
    bullets: Array.from(
      { length: 9 },
      () => "Planned, planted and watered the long border through a dry summer and kept it in flower until the first frost."
    ),
  };
}

/** One box per word: [text, xMin, xMax]; rows are stacked 14 pt apart unless `top` is given. */
function bbox(rows: { words: [string, number, number][]; top?: number }[]): string {
  const lines = rows.map((row, i) => {
    const top = row.top ?? 100 + i * 14;
    const words = row.words
      .map(([text, xMin, xMax]) => `<word xMin="${xMin}" yMin="${top}" xMax="${xMax}" yMax="${top + 11}">${text}</word>`)
      .join("");
    return `<line xMin="${row.words[0][1]}" yMin="${top}" xMax="${row.words[row.words.length - 1][2]}" yMax="${top + 11}">${words}</line>`;
  });
  return `<doc><page width="612.000000" height="792.000000"><flow><block>${lines.join("")}</block></flow></page></doc>`;
}

describe("findOrphans", () => {
  const full: [string, number, number][] = [["long", 54, 300], ["line", 305, 540]];

  it("reports a one-word last line of a wrapped paragraph", () => {
    assert.deepEqual(findOrphans(bbox([{ words: full }, { words: [["end.", 54, 75]] }]), 12), [
      { page: 1, text: "end." },
    ]);
  });

  it("reports a one-word last line of a wrapped paragraph in the middle of a block", () => {
    const xml = bbox([{ words: full }, { words: [["end.", 68, 89]] }, { words: [["•", 54, 58], ...[["next", 68, 540] as [string, number, number]]] }]);
    assert.deepEqual(findOrphans(xml, 12), [{ page: 1, text: "end." }]);
  });

  it("does not report a one-word paragraph such as a heading inside a block", () => {
    const short: [string, number, number][] = [["Pruned", 68, 110], ["roses.", 114, 150]];
    const next: [string, number, number][] = [["•", 54, 58], ["Trained", 68, 540]];
    assert.deepEqual(findOrphans(bbox([{ words: short }, { words: [["Skills", 54, 90]] }, { words: next }]), 12), []);
  });

  it("does not report a one-word line that would have fitted on the line above", () => {
    assert.deepEqual(findOrphans(bbox([{ words: [["Regards,", 54, 100]] }, { words: [["Robin", 54, 80]] }]), 12), []);
  });

  it("ignores long words, two words, one-line blocks and text sharing a row", () => {
    assert.deepEqual(findOrphans(bbox([{ words: full }, { words: [["extraordinarily", 54, 130]] }]), 12), []);
    assert.deepEqual(findOrphans(bbox([{ words: full }, { words: [["the", 54, 70], ["end.", 74, 95]] }]), 12), []);
    assert.deepEqual(findOrphans(bbox([{ words: [["end.", 54, 75]] }]), 12), []);
    assert.deepEqual(
      findOrphans(bbox([{ words: [["Gardener", 54, 500]], top: 100 }, { words: [["2020", 518, 540]], top: 100 }]), 12),
      []
    );
  });
});

/** Runs inspectPdf against stand-ins for poppler that print the given outputs. */
async function inspectWith(pageCount: number, bboxOutput: string) {
  const dir = mkdtempSync(join(tmpdir(), "render-test-"));
  const fake = (name: string, output: string) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\ncat <<'END'\n${output}\nEND\n`);
    chmodSync(path, 0o755);
    return path;
  };
  try {
    return await withEnv(
      { PDFINFO_BIN: fake("pdfinfo", `Pages:          ${pageCount}`), PDFTOTEXT_BIN: fake("pdftotext", bboxOutput) },
      () => inspectPdf(Buffer.from("x"))
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("inspectPdf output checks", () => {
  const line = `<line xMin="54" yMin="100" xMax="90" yMax="111"><word xMin="54" yMin="100" xMax="90" yMax="111">Robin</word></line>`;
  const textPage = `<page width="612" height="792"><flow><block>${line}</block></flow></page>`;
  const emptyPage = `<page width="612" height="792"></page>`;
  const doc = (...pages: string[]) => `<html><body><doc>${pages.join("")}</doc></body></html>`;
  const failure = { ok: false, error: "PDF inspection failed" };

  it("allows an empty page next to a page with text and counts it", async () => {
    assert.deepEqual(await inspectWith(2, doc(textPage, emptyPage)), {
      ok: true,
      data: { pages: 2, orphans: [], lastPageLines: 0 },
    });
  });

  for (const [problem, pages, output] of [
    ["one empty page where pdfinfo counted two", 2, doc(emptyPage)],
    ["fewer pages than pdfinfo counted", 2, doc(textPage)],
    ["more pages than pdfinfo counted", 1, doc(textPage, textPage)],
    ["no text line on any page", 2, doc(emptyPage, emptyPage)],
    ["no pages at all", 0, doc()],
    ["no output", 1, ""],
    ["output cut off mid page", 2, doc(textPage, textPage).slice(0, -30)],
    ["a page that is never closed", 2, doc(textPage, `<page width="612" height="792">`)],
    ["a line without words", 1, doc(textPage.replace(line, `<line yMin="1" yMax="2"></line>`))],
    ["a word without coordinates", 1, doc(textPage.replace(`<word xMin="54"`, "<word"))],
    ["a page without a width", 1, doc(textPage.replace(`width="612" `, ""))],
    ["an unknown entity in a word", 1, doc(textPage.replace("Robin", "&bogus;"))],
  ] as const) {
    it(`fails on ${problem}`, async () => {
      assert.deepEqual(await inspectWith(pages, output), failure);
    });
  }
});

describe("renderPdf without LibreOffice", () => {
  it("returns a generic error when the binary is missing", async () => {
    const result = await withEnv({ SOFFICE_BIN: "/nonexistent/soffice" }, () => renderPdf(Buffer.from("x")));
    assert.deepEqual(result, { ok: false, error: "PDF renderer is not available" });
  });

  it("times out a hung renderer and removes its temp directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "render-test-"));
    const fake = join(dir, "soffice");
    writeFileSync(fake, "#!/bin/sh\nsleep 30\n");
    chmodSync(fake, 0o755);
    try {
      const result = await withEnv({ SOFFICE_BIN: fake, TMPDIR: dir }, () =>
        renderPdf(Buffer.from("x"), { timeoutMs: 300 })
      );
      assert.deepEqual(result, { ok: false, error: "PDF rendering timed out" });
      assert.deepEqual(readdirSync(dir), ["soffice"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("render and inspect", { skip: binariesMissing }, () => {
  it("reports 3 pages for a long CV, rendered twice at once", async () => {
    const docx = await buildCvDocx(cvWith("Keeps gardens healthy.", Array.from({ length: 11 }, (_, i) => longRole(i + 1))));
    const rendered = await Promise.all([renderPdf(docx), renderPdf(docx)]);
    for (const result of rendered) {
      assert.ok(result.ok);
      const inspected = await inspectPdf(result.pdf);
      assert.ok(inspected.ok);
      assert.equal(inspected.data.pages, 3);
      assert.ok(inspected.data.lastPageLines > 0);
    }
  });

  it("reports a planted single-word last line as an orphan", async () => {
    // 56 "m" at 11 pt fill about 480 of the 504 pt column, so the next word cannot fit.
    const result = await renderPdf(await buildCvDocx(cvWith(`${"m".repeat(56)} planted.`)));
    assert.ok(result.ok);
    const inspected = await inspectPdf(result.pdf);
    assert.ok(inspected.ok);
    assert.equal(inspected.data.pages, 1);
    assert.deepEqual(inspected.data.orphans, [{ page: 1, text: "planted." }]);
    const text = await pdfToText(result.pdf);
    assert.ok(text.ok);
    assert.match(text.text, /Robin Example/);
  });

  it("reads the text of a .docx that LibreOffice saved", async () => {
    const dir = mkdtempSync(join(tmpdir(), "render-test-"));
    try {
      writeFileSync(join(dir, "note.txt"), "Robin Example\nHead Gardener\n");
      const profile = `-env:UserInstallation=${pathToFileURL(join(dir, "profile")).href}`;
      const convert = ["--headless", "--infilter=Text (encoded):UTF8", "--convert-to", "docx", "--outdir", dir];
      spawnSync("soffice", [profile, ...convert, join(dir, "note.txt")], { stdio: "ignore" });
      assert.equal(await docxToText(readFileSync(join(dir, "note.docx"))), "Robin Example\nHead Gardener");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails generically on input that is not a PDF", async () => {
    assert.deepEqual(await inspectPdf(Buffer.from("nope")), { ok: false, error: "PDF inspection failed" });
    assert.deepEqual(await pdfToText(Buffer.from("nope")), { ok: false, error: "PDF text extraction failed" });
  });
});
