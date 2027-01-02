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
  const tops = rows.map((row, i) => row.top ?? 100 + i * 14);
  const lines = rows.map((row, i) => {
    const top = tops[i];
    const words = row.words
      .map(([text, xMin, xMax]) => `<word xMin="${xMin}" yMin="${top}" xMax="${xMax}" yMax="${top + 11}">${text}</word>`)
      .join("");
    return `<line xMin="${row.words[0][1]}" yMin="${top}" xMax="${row.words[row.words.length - 1][2]}" yMax="${top + 11}">${words}</line>`;
  });
  const left = Math.min(...rows.map((row) => row.words[0][1]));
  const right = Math.max(...rows.map((row) => row.words[row.words.length - 1][2]));
  const block = `<block xMin="${left}" yMin="${Math.min(...tops)}" xMax="${right}" yMax="${Math.max(...tops) + 11}">${lines.join("")}</block>`;
  return `<html><body><doc><page width="612.000000" height="792.000000"><flow>${block}</flow></page></doc></body></html>`;
}

describe("findOrphans", () => {
  const full: [string, number, number][] = [["long", 54, 300], ["line", 305, 540]];

  it("reports a one-word last line of a wrapped paragraph", () => {
    assert.deepEqual(findOrphans(bbox([{ words: full }, { words: [["end.", 54, 75]] }]), 12), [
      { page: 1, text: "end.", paragraph: "long line end." },
    ]);
  });

  it("reports a one-word last line of a wrapped paragraph in the middle of a block", () => {
    const xml = bbox([{ words: full }, { words: [["end.", 68, 89]] }, { words: [["•", 54, 58], ...[["next", 68, 540] as [string, number, number]]] }]);
    assert.deepEqual(findOrphans(xml, 12), [{ page: 1, text: "end.", paragraph: "long line end." }]);
  });

  it("gives the whole paragraph the word ends, from its first line, without its bullet glyph", () => {
    const bullet = (first: string): [string, number, number][] => [["•", 54, 58], [first, 68, 300], ["on", 305, 540]];
    const xml = bbox([
      { words: bullet("Pruned") },
      { words: [["roses.", 68, 100]] },
      { words: bullet("Trained") },
      { words: [["and", 68, 300], ["tied", 305, 540]] },
      { words: [["vines.", 68, 100]] },
      { words: bullet("Mowed") },
    ]);
    assert.deepEqual(findOrphans(xml, 12), [
      { page: 1, text: "roses.", paragraph: "Pruned on roses." },
      { page: 1, text: "vines.", paragraph: "Trained on and tied vines." },
    ]);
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

  it("merges tens of thousands of lines that share a row without copying the row each time", () => {
    const box = `xMin="54" yMin="100" xMax="90" yMax="111"`;
    const lines = `<line ${box}><word ${box}>end.</word></line>`.repeat(60_000);
    const xml = `<html><body><doc><page width="612" height="792"><flow><block ${box}>${lines}</block></flow></page></doc></body></html>`;
    // CPU time of this process, not wall time: other test files run alongside and would stretch a wall clock.
    const started = process.cpuUsage();
    assert.deepEqual(findOrphans(xml, 12), []);
    const used = process.cpuUsage(started);
    const usedMs = (used.user + used.system) / 1000;
    assert.ok(usedMs < 1200, `read in ${usedMs} ms`);
  });

  it("throws on a layout it cannot trust", () => {
    const sound = bbox([{ words: full }, { words: [["end.", 54, 75]] }]);
    for (const xml of [sound.replace(">end.<", "> <"), sound.replace("<doc>", "<doc><page>"), sound.slice(0, -20), ""]) {
      assert.throws(() => findOrphans(xml, 12), { message: "PDF layout is not readable" });
    }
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
  const box = `xMin="54" yMin="100" xMax="90" yMax="111"`;
  const word = `<word ${box}>Robin</word>`;
  const line = `<line ${box}>${word}</line>`;
  const block = `<block ${box}>${line}</block>`;
  const textPage = `<page width="612" height="792"><flow>${block}</flow></page>`;
  const emptyPage = `<page width="612" height="792"></page>`;
  const doc = (...pages: string[]) => `<html><body><doc>${pages.join("")}</doc></body></html>`;
  const failure = { ok: false, error: "PDF inspection failed" };
  const onePage = { ok: true, data: { pages: 1, orphans: [], lastPageLines: 1 } };

  it("allows an empty page next to a page with text and counts it", async () => {
    assert.deepEqual(await inspectWith(2, doc(textPage, emptyPage)), {
      ok: true,
      data: { pages: 2, orphans: [], lastPageLines: 0 },
    });
  });

  it("reads the document as poppler writes it, with its DOCTYPE, head and indentation", async () => {
    const output = [
      '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd"><html xmlns="http://www.w3.org/1999/xhtml">',
      "<head>",
      "<title>Robin &amp; Example</title>",
      '<meta name="Producer" content="Invented Writer"/>',
      "</head>",
      "<body>",
      "<doc>",
      `  ${textPage.replace("<flow>", "\n    <flow>\n      ").replace("</flow>", "\n    </flow>\n  ")}`,
      "</doc>",
      "</body>",
      "</html>",
    ].join("\n");
    assert.deepEqual(await inspectWith(1, output), onePage);
  });

  it("allows boxes up to CV_RENDER_BBOX_TOLERANCE_PT outside the page", async () => {
    const overhang = doc(textPage.replaceAll(`xMin="54"`, `xMin="-0.5"`));
    assert.deepEqual(await inspectWith(1, overhang), onePage);
    assert.deepEqual(await withEnv({ CV_RENDER_BBOX_TOLERANCE_PT: "0.25" }, () => inspectWith(1, overhang)), failure);
  });

  const inWord = (from: string, to: string) => doc(textPage.replace(word, word.replace(from, to)));
  for (const [problem, pages, output] of [
    ["one empty page where pdfinfo counted two", 2, doc(emptyPage)],
    ["fewer pages than pdfinfo counted", 2, doc(textPage)],
    ["more pages than pdfinfo counted", 1, doc(textPage, textPage)],
    ["no text line on any page", 2, doc(emptyPage, emptyPage)],
    ["no pages at all", 0, doc()],
    ["no output", 1, ""],
    ["output cut off mid page", 2, doc(textPage, textPage).slice(0, -30)],
    ["a page that is never closed", 2, doc(textPage, `<page width="612" height="792">`)],
    ["a line without words", 2, doc(textPage, textPage.replace(word, ""))],
    ["a block without lines", 2, doc(textPage, textPage.replace(line, ""))],
    ["a flow without blocks", 2, doc(textPage, textPage.replace(block, ""))],
    ["a word without coordinates", 1, doc(textPage.replace(`<word ${box}`, "<word"))],
    ["a page without a width", 1, doc(textPage.replace(`width="612" `, ""))],
    ["an unknown entity in a word", 1, inWord("Robin", "&bogus;")],
    ["a word with no text", 1, doc(textPage.replace(word, `<word ${box}/>`))],
    ["a word of spaces only", 1, inWord("Robin", " \u00a0 ")],
    ["a page of zero width", 1, doc(textPage.replace(`width="612"`, `width="0"`))],
    ["a page of zero height", 1, doc(textPage.replace(`height="792"`, `height="0.000000"`))],
    ["a page of negative width", 1, doc(textPage.replace(`width="612"`, `width="-612"`))],
    ["a word whose x range is inverted", 1, inWord(`xMin="54"`, `xMin="95"`)],
    ["a word whose y range is inverted", 1, inWord(`yMax="111"`, `yMax="99"`)],
    ["a word of zero width", 1, inWord(`xMax="90"`, `xMax="54"`)],
    ["a line whose y range is inverted", 1, doc(textPage.replace(`<line ${box}`, `<line xMin="54" yMin="111" xMax="90" yMax="100"`))],
    ["a block of zero height", 1, doc(textPage.replace(`<block ${box}`, `<block xMin="54" yMin="100" xMax="90" yMax="100"`))],
    ["a word beyond the right edge of its page", 1, doc(textPage.replaceAll(`xMax="90"`, `xMax="700"`))],
    ["a word below the bottom edge of its page", 1, doc(textPage.replaceAll(`yMax="111"`, `yMax="800"`))],
    ["a coordinate that is not finite", 1, inWord(`xMax="90"`, `xMax="Infinity"`)],
    ["a coordinate that is not a decimal number", 1, inWord(`xMin="54"`, `xMin="0x36"`)],
    ["a coordinate in exponent form", 1, inWord(`xMin="54"`, `xMin="5.4e1"`)],
    ["a word directly inside a block", 1, doc(textPage.replace(line, word))],
    ["a line directly inside a page", 1, doc(textPage.replace(`<flow>${block}</flow>`, line))],
    ["a block inside a line", 1, doc(textPage.replace(word, `${word}${block}`))],
    ["a page inside a page", 2, doc(textPage.replace("<flow>", `${emptyPage}<flow>`))],
    ["an element poppler does not write", 1, doc(textPage.replace(word, `<span>${word}</span>`))],
    ["an element inside a word", 1, inWord("Robin", "Rob<b>in</b>")],
    ["text outside a word", 1, doc(textPage.replace(word, `stray${word}`))],
    ["text in the head outside the title", 1, doc(textPage).replace("<body>", "<head>stray</head><body>")],
    ["text before the body", 1, doc(textPage).replace("<body>", "stray<body>")],
    ["a page outside the doc element", 1, `<html><body>${textPage}</body></html>`],
    ["a doc element outside the body", 1, `<html><doc>${textPage}</doc></html>`],
    ["a doc element as the root", 1, `<doc>${textPage}</doc>`],
    ["two doc elements", 2, `<html><body><doc>${textPage}</doc><doc>${textPage}</doc></body></html>`],
    ["two bodies", 2, `<html><body><doc>${textPage}</doc></body><body><doc>${textPage}</doc></body></html>`],
    ["a DOCTYPE that declares entities", 1, `<!DOCTYPE html [<!ENTITY x "y">]>${doc(textPage)}`],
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
    assert.deepEqual(inspected.data.orphans, [{ page: 1, text: "planted.", paragraph: `${"m".repeat(56)} planted.` }]);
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
