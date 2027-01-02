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
import { getEnvFloat, getEnvNumber, getEnvString } from "../../../../lib/env";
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
const DEFAULT_BBOX_TOLERANCE_PT = 1;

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

export const RENDER_ERRORS = {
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

interface Box {
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
}

interface LayoutWord extends Box {
  text: string;
}

interface LayoutLine extends Box {
  words: LayoutWord[];
}

interface LayoutBlock extends Box {
  lines: LayoutLine[];
}

interface LayoutFlow {
  blocks: LayoutBlock[];
}

interface LayoutPage {
  width: number;
  height: number;
  /** Empty for a page without text. */
  flows: LayoutFlow[];
}

type Layout = { ok: true; pages: LayoutPage[] } | { ok: false; error: string };

const UNREADABLE_LAYOUT = "PDF layout is not readable";

/**
 * Every element `pdftotext -bbox-layout` writes (checked against poppler 26.12)
 * and the one parent each may have. The root, html, has none.
 */
const BBOX_PARENT = new Map<string, string | undefined>([
  ["html", undefined],
  ["head", "html"],
  ["title", "head"],
  ["meta", "head"],
  ["body", "html"],
  ["doc", "body"],
  ["page", "doc"],
  ["flow", "page"],
  ["block", "flow"],
  ["line", "block"],
  ["word", "line"],
]);
/** Elements a document holds once. */
const BBOX_SINGLE = new Set(["head", "body", "doc"]);
/** poppler prints coordinates with %f. */
const DECIMAL = /^-?\d+(?:\.\d+)?$/;

function unreadableLayout(): never {
  throw new Error(UNREADABLE_LAYOUT);
}

function decimal(attributes: ReadonlyMap<string, string>, name: string): number {
  const value = attributes.get(name);
  const parsed = value !== undefined && DECIMAL.test(value) ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : unreadableLayout();
}

/** A box with ordered, non-empty ranges that lies on `page`, give or take `tolerance` points. */
function boxOn(attributes: ReadonlyMap<string, string>, page: LayoutPage, tolerance: number): Box {
  const box = {
    xMin: decimal(attributes, "xMin"),
    yMin: decimal(attributes, "yMin"),
    xMax: decimal(attributes, "xMax"),
    yMax: decimal(attributes, "yMax"),
  };
  const onPage =
    box.xMin >= -tolerance &&
    box.yMin >= -tolerance &&
    box.xMax <= page.width + tolerance &&
    box.yMax <= page.height + tolerance;
  return box.xMin < box.xMax && box.yMin < box.yMax && onPage ? box : unreadableLayout();
}

/**
 * The bbox document as typed pages, or a failure. It is a failure unless:
 * - it is well-formed XML holding only the elements above, each under its one
 *   parent (html > body > doc > page > flow > block > line > word), with one
 *   body and one doc, and no text outside a word or the title;
 * - every page has a width and a height above zero;
 * - every block, line and word has decimal coordinates with xMin < xMax and
 *   yMin < yMax, inside its page give or take CV_RENDER_BBOX_TOLERANCE_PT;
 * - every flow has a block, every block a line, every line a word, and every
 *   word text that is not blank;
 * - there is at least one word.
 */
function readLayout(bboxXml: string): Layout {
  const tolerance = Math.max(0, getEnvFloat("CV_RENDER_BBOX_TOLERANCE_PT", DEFAULT_BBOX_TOLERANCE_PT));
  const pages: LayoutPage[] = [];
  const seen = new Set<string>();
  let page: LayoutPage | undefined;
  let flow: LayoutFlow | undefined;
  let block: LayoutBlock | undefined;
  let line: LayoutLine | undefined;
  let word: LayoutWord | undefined;
  let inTitle = false;
  let words = 0;
  // The nesting check makes the last page, flow, block or line opened the one that encloses a new element.
  const enclosing = <T>(parent: T | undefined): T => parent ?? unreadableLayout();
  try {
    readStrictXml(
      bboxXml,
      {
        open(name, attributes, path) {
          if (!BBOX_PARENT.has(name) || BBOX_PARENT.get(name) !== path[path.length - 2]) unreadableLayout();
          if (BBOX_SINGLE.has(name) && seen.has(name)) unreadableLayout();
          seen.add(name);
          if (name === "title") {
            inTitle = true;
          } else if (name === "page") {
            page = { width: decimal(attributes, "width"), height: decimal(attributes, "height"), flows: [] };
            if (page.width <= 0 || page.height <= 0) unreadableLayout();
            pages.push(page);
          } else if (name === "flow") {
            flow = { blocks: [] };
            enclosing(page).flows.push(flow);
          } else if (name === "block") {
            block = { ...boxOn(attributes, enclosing(page), tolerance), lines: [] };
            enclosing(flow).blocks.push(block);
          } else if (name === "line") {
            line = { ...boxOn(attributes, enclosing(page), tolerance), words: [] };
            enclosing(block).lines.push(line);
          } else if (name === "word") {
            word = { ...boxOn(attributes, enclosing(page), tolerance), text: "" };
            enclosing(line).words.push(word);
          }
        },
        close(name) {
          if (name === "title") {
            inTitle = false;
          } else if (name === "word") {
            if (!word?.text.trim()) unreadableLayout();
            words++;
            word = undefined;
          } else if (name === "line" && !line?.words.length) unreadableLayout();
          else if (name === "block" && !block?.lines.length) unreadableLayout();
          else if (name === "flow" && !flow?.blocks.length) unreadableLayout();
        },
        text(value) {
          if (word) word.text += value;
          else if (!inTitle && value.trim()) unreadableLayout();
        },
      },
      { allowDoctype: true }
    );
  } catch {
    return { ok: false, error: UNREADABLE_LAYOUT };
  }
  return words > 0 ? { ok: true, pages } : { ok: false, error: UNREADABLE_LAYOUT };
}

/** One visual line: poppler lines that overlap vertically are the same row. */
interface Row {
  words: LayoutWord[];
  yMin: number;
  yMax: number;
}

function toRows(lines: LayoutLine[]): Row[] {
  const rows: Row[] = [];
  for (const { words, yMin, yMax } of lines) {
    const same = rows.find((row) => Math.min(row.yMax, yMax) - Math.max(row.yMin, yMin) > (yMax - yMin) / 2);
    if (same) for (const word of words) same.words.push(word);
    else rows.push({ words: [...words], yMin, yMax });
  }
  for (const row of rows) row.words.sort((a, b) => a.xMin - b.xMin);
  return rows.sort((a, b) => a.yMin - b.yMin);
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
  const layout = readLayout(bboxXml);
  if (!layout.ok) throw new Error(layout.error);
  return orphansOf(layout.pages, maxChars);
}

function orphansOf(pages: LayoutPage[], maxChars: number): PdfInspection["orphans"] {
  const orphans: PdfInspection["orphans"] = [];
  pages.forEach((page, index) => {
    const blocks = page.flows.flatMap((flow) => flow.blocks);
    // Side margins are equal, so the text column ends one left margin short of the page edge.
    let left = Number.POSITIVE_INFINITY;
    let right = Number.NEGATIVE_INFINITY;
    for (const word of blocks.flatMap((block) => block.lines).flatMap((line) => line.words)) {
      left = Math.min(left, word.xMin);
      right = Math.max(right, word.xMax);
    }
    const columnRight = Math.max(page.width - left, right);
    for (const rows of blocks.map((block) => toRows(block.lines))) {
      rows.forEach((row, i) => {
        const [word] = row.words;
        if (i === 0 || row.words.length !== 1 || [...word.text].length > maxChars) return;
        if (!wraps(rows[i - 1], row, columnRight)) return;
        if (i + 1 < rows.length && wraps(row, rows[i + 1], columnRight)) return;
        let start = i - 1;
        while (start > 0 && wraps(rows[start - 1], rows[start], columnRight)) start--;
        const words = rows.slice(start, i + 1).flatMap((paragraphRow) => paragraphRow.words.map((entry) => entry.text));
        if (BULLET_GLYPH.test(words[0])) words.shift();
        orphans.push({ page: index + 1, text: word.text, paragraph: words.join(" ") });
      });
    }
  });
  return orphans;
}

/**
 * Fails unless poppler's two outputs agree on the page count and the layout
 * passes every check in `readLayout`: an empty, partial or impossible answer
 * must not read as a clean layout.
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
  const layout = readLayout(bbox);
  if (!layout.ok || layout.pages.length !== pages) return failure;
  const lastPage = layout.pages[layout.pages.length - 1];
  const lastPageLines = toRows(lastPage.flows.flatMap((flow) => flow.blocks).flatMap((block) => block.lines));
  const maxChars = getEnvNumber("CV_ORPHAN_MAX_CHARS", DEFAULT_ORPHAN_MAX_CHARS);
  return {
    ok: true,
    data: { pages, orphans: orphansOf(layout.pages, maxChars), lastPageLines: lastPageLines.length },
  };
}
