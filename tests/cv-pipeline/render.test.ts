import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCvDocx } from "../../app/api/lib/cv-pipeline/cv-docx";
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

  it("reports a wrapped single short word", () => {
    assert.deepEqual(findOrphans(bbox([{ words: full }, { words: [["end.", 54, 75]] }]), 12), [
      { page: 1, text: "end." },
    ]);
  });

  it("reports one inside a block that holds further paragraphs", () => {
    const xml = bbox([{ words: full }, { words: [["end.", 68, 89]] }, { words: [["•", 54, 58], ...[["next", 68, 540] as [string, number, number]]] }]);
    assert.deepEqual(findOrphans(xml, 12), [{ page: 1, text: "end." }]);
  });

  it("ignores a short line when the previous line had room for it", () => {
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

  it("fails generically on input that is not a PDF", async () => {
    assert.deepEqual(await inspectPdf(Buffer.from("nope")), { ok: false, error: "PDF inspection failed" });
    assert.deepEqual(await pdfToText(Buffer.from("nope")), { ok: false, error: "PDF text extraction failed" });
  });
});
