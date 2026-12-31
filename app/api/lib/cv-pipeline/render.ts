/**
 * .docx -> PDF with LibreOffice and PDF inspection with poppler. Every call uses
 * its own temp directory (and LibreOffice profile), so calls may run at once.
 * Documents are private: nothing is logged and error strings are generic.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getEnvNumber, getEnvString } from "../../../../lib/env";
import type { PdfInspection } from "./types";
import { readStrictXml } from "./strict-xml";

export interface RenderPdfOptions {
  /** Overrides CV_RENDER_TIMEOUT_MS. */
  timeoutMs?: number;
}

type RunResult = { ok: true; stdout: string } | { ok: false; reason: "missing" | "timeout" | "failed" };

const DEFAULT_RENDER_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_ORPHAN_MAX_CHARS = 12;

/** Runs a binary without a shell; kills its whole process group on timeout (soffice forks). */
function run(command: string, args: string[], options: RenderPdfOptions): Promise<RunResult> {
  const timeoutMs = Math.max(
    1,
    options.timeoutMs ?? getEnvNumber("CV_RENDER_TIMEOUT_MS", DEFAULT_RENDER_TIMEOUT_MS)
  );
  const maxBytes = Math.max(1, getEnvNumber("CV_RENDER_MAX_OUTPUT_BYTES", DEFAULT_MAX_OUTPUT_BYTES));
  return new Promise((resolve) => {
    const child = spawn(command, args, { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let size = 0;
    let stopped: "timeout" | "failed" | undefined;
    const stop = (reason: "timeout" | "failed") => {
      stopped = reason;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // The group already exited.
      }
    };
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    const finish = (result: RunResult) => {
      clearTimeout(timer);
      resolve(result);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) stop("failed");
      else chunks.push(chunk);
    });
    child.on("error", (error: NodeJS.ErrnoException) =>
      finish({ ok: false, reason: error.code === "ENOENT" ? "missing" : "failed" })
    );
    child.on("close", (code) => {
      if (stopped) finish({ ok: false, reason: stopped });
      else if (code === 0) finish({ ok: true, stdout: Buffer.concat(chunks).toString("utf8") });
      else finish({ ok: false, reason: "failed" });
    });
  });
}

async function withTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "cv-render-"));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

const RENDER_ERRORS = {
  missing: "PDF renderer is not available",
  timeout: "PDF rendering timed out",
  failed: "PDF rendering failed",
} as const;

export async function renderPdf(
  docx: Buffer,
  opts: RenderPdfOptions = {}
): Promise<{ ok: true; pdf: Buffer } | { ok: false; error: string }> {
  try {
    return await withTempDir(async (dir) => {
      const input = join(dir, "document.docx");
      await writeFile(input, docx);
      const result = await run(
        getEnvString("SOFFICE_BIN", "soffice")!,
        [
          `-env:UserInstallation=${pathToFileURL(join(dir, "profile")).href}`,
          "--headless",
          "--norestore",
          "--convert-to",
          "pdf",
          "--outdir",
          dir,
          input,
        ],
        opts
      );
      if (!result.ok) return { ok: false as const, error: RENDER_ERRORS[result.reason] };
      // soffice can exit 0 without writing anything; a missing file lands in the catch.
      return { ok: true as const, pdf: await readFile(join(dir, "document.pdf")) };
    });
  } catch {
    return { ok: false, error: RENDER_ERRORS.failed };
  }
}

/** Runs one poppler tool over the PDF and returns its stdout. */
async function runOnPdf(
  pdf: Buffer,
  command: string,
  argsFor: (path: string) => string[]
): Promise<string | null> {
  try {
    return await withTempDir(async (dir) => {
      const path = join(dir, "document.pdf");
      await writeFile(path, pdf);
      const result = await run(command, argsFor(path), {});
      return result.ok ? result.stdout : null;
    });
  } catch {
    return null;
  }
}

const pdftotextBin = () => getEnvString("PDFTOTEXT_BIN", "pdftotext")!;

export async function pdfToText(
  pdf: Buffer
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const text = await runOnPdf(pdf, pdftotextBin(), (path) => ["-layout", "-enc", "UTF-8", path, "-"]);
  return text === null ? { ok: false, error: "PDF text extraction failed" } : { ok: true, text };
}

interface Word {
  text: string;
  xMin: number;
  xMax: number;
}

/** One visual line: poppler lines that overlap vertically are the same row. */
interface Row {
  words: Word[];
  yMin: number;
  yMax: number;
}

interface Page {
  width: number;
  /** All rows of the page; text at both margins can sit in separate blocks. */
  rows: Row[];
  blocks: Row[][];
}

function attribute(attributes: ReadonlyMap<string, string>, name: string): number {
  const value = attributes.get(name)?.trim();
  const parsed = value ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed)) throw new Error("bbox element without a number");
  return parsed;
}

function toRows(lines: Row[]): Row[] {
  const rows: Row[] = [];
  for (const { words, yMin, yMax } of lines) {
    if (!words.length) throw new Error("bbox line without words");
    const same = rows.find((row) => Math.min(row.yMax, yMax) - Math.max(row.yMin, yMin) > (yMax - yMin) / 2);
    if (same) same.words.push(...words);
    else rows.push({ words: [...words], yMin, yMax });
  }
  for (const row of rows) row.words.sort((a, b) => a.xMin - b.xMin);
  return rows.sort((a, b) => a.yMin - b.yMin);
}

/** Throws on output that is cut off, malformed or missing a coordinate. */
function parsePages(bboxXml: string): Page[] {
  const pages: { width: number; lines: Row[]; blocks: Row[][] }[] = [];
  let block: Row[] = [];
  let line: Row | undefined;
  let word: Word | undefined;
  readStrictXml(bboxXml, {
    open(name, attributes) {
      if (name === "page") pages.push({ width: attribute(attributes, "width"), lines: [], blocks: [] });
      else if (name === "block") block = [];
      else if (name === "line") {
        line = { words: [], yMin: attribute(attributes, "yMin"), yMax: attribute(attributes, "yMax") };
      } else if (name === "word") {
        word = { text: "", xMin: attribute(attributes, "xMin"), xMax: attribute(attributes, "xMax") };
      }
    },
    close(name) {
      if (name === "word" && word) {
        line?.words.push(word);
        word = undefined;
      } else if (name === "line" && line) {
        pages.at(-1)?.lines.push(line);
        block.push(line);
        line = undefined;
      } else if (name === "block") {
        pages.at(-1)?.blocks.push(toRows(block));
        block = [];
      }
    },
    text(value) {
      if (word) word.text += value;
    },
  }, { allowDoctype: true });
  return pages.map(({ width, lines, blocks }) => ({ width, rows: toRows(lines), blocks }));
}

const BULLET_GLYPH = /^[•●▪‣◦]$/;

/**
 * Poppler often puts several paragraphs (bullets above all) in one block, so a
 * row continues the one above only if its first word could not have fitted there.
 */
function wraps(above: Row, row: Row, columnRight: number): boolean {
  const first = row.words[0];
  if (BULLET_GLYPH.test(first.text)) return false;
  const last = above.words[above.words.length - 1];
  // A quarter of the line height approximates the width of a space.
  const space = (above.yMax - above.yMin) / 4;
  return last.xMax + space + (first.xMax - first.xMin) > columnRight;
}

/**
 * Orphan rule, on `pdftotext -bbox-layout` output: the last line of a paragraph
 * of two or more lines that holds one word of at most `maxChars` characters.
 *
 * Paragraphs are inferred from wrapping, not taken from poppler's blocks: one
 * block often holds several paragraphs, so "last line of a block" would miss a
 * one-word ending in the middle of a block and report one-word headings. A line
 * belongs to the paragraph above only if its word could not have fitted there
 * (a heading after a line that fills the column still looks wrapped).
 */
export function findOrphans(bboxXml: string, maxChars: number): PdfInspection["orphans"] {
  return orphansOf(parsePages(bboxXml), maxChars);
}

function orphansOf(parsed: Page[], maxChars: number): PdfInspection["orphans"] {
  const orphans: PdfInspection["orphans"] = [];
  parsed.forEach((page, index) => {
    const words = page.blocks.flat().flatMap((row) => row.words);
    // Side margins are equal, so the text column ends one left margin short of the page edge.
    const columnRight = Math.max(
      page.width - Math.min(...words.map((w) => w.xMin)),
      ...words.map((w) => w.xMax)
    );
    for (const rows of page.blocks) {
      rows.forEach((row, i) => {
        const [word] = row.words;
        if (i === 0 || row.words.length !== 1 || [...word.text].length > maxChars) return;
        if (!wraps(rows[i - 1], row, columnRight)) return;
        if (i + 1 < rows.length && wraps(row, rows[i + 1], columnRight)) return;
        orphans.push({ page: index + 1, text: word.text });
      });
    }
  });
  return orphans;
}

/**
 * Fails unless poppler's two outputs agree on the page count and there is text
 * to inspect: an empty or partial answer must not read as a clean layout.
 */
export async function inspectPdf(
  pdf: Buffer
): Promise<{ ok: true; data: PdfInspection } | { ok: false; error: string }> {
  const failure = { ok: false as const, error: "PDF inspection failed" };
  const info = await runOnPdf(pdf, getEnvString("PDFINFO_BIN", "pdfinfo")!, (path) => [path]);
  const pages = Number(/^Pages:\s+(\d+)/m.exec(info ?? "")?.[1]);
  if (!pages) return failure;
  const bbox = await runOnPdf(pdf, pdftotextBin(), (path) => ["-bbox-layout", "-enc", "UTF-8", path, "-"]);
  if (bbox === null) return failure;
  try {
    const parsed = parsePages(bbox);
    const lastPage = parsed.at(-1);
    if (!lastPage || parsed.length !== pages || !parsed.some((page) => page.rows.length)) return failure;
    const maxChars = getEnvNumber("CV_ORPHAN_MAX_CHARS", DEFAULT_ORPHAN_MAX_CHARS);
    return {
      ok: true,
      data: { pages, orphans: orphansOf(parsed, maxChars), lastPageLines: lastPage.rows.length },
    };
  } catch {
    return failure;
  }
}
