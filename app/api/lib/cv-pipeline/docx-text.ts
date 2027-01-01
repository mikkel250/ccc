/**
 * Plain text of a .docx: paragraphs in order, tabs kept, list items marked.
 *
 * jszip reads the directory, and only word/document.xml is inflated. The
 * archive's other entries and all CRCs are not checked: the inputs are the
 * owner's own files and documents this pipeline built.
 */
import JSZip from "jszip";
import { getEnvNumber } from "../../../../lib/env";
import { readStrictXml } from "./strict-xml";

const DOCUMENT_PART = "word/document.xml";
const DEFAULT_MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const BULLET_MARK = "• ";
const UNREADABLE = "Could not read .docx file";

function unreadable(): never {
  throw new Error(UNREADABLE);
}

function byteLimit(key: string, defaultValue: number): number {
  return Math.max(1, getEnvNumber(key, defaultValue));
}

/**
 * Inflates one entry, handing each chunk to `keep`.
 * Rejects as soon as more than `maxBytes` have come out, and stops the stream:
 * jszip then finishes the input block it is on (16 KiB) and reads no further.
 * What that one block still inflates to (about 16 MiB at deflate's best ratio)
 * sits in the paused stream until it is collected.
 */
function inflateEntry(
  entry: JSZip.JSZipObject,
  maxBytes: number,
  keep: (chunk: Buffer) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const stream = entry.nodeStream("nodebuffer");
    stream
      .on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= maxBytes) return keep(chunk);
        stream.pause();
        reject(new Error(UNREADABLE));
      })
      .on("error", reject)
      .on("end", () => resolve());
  });
}

/** The bytes of word/document.xml. Rejects on any archive jszip refuses and on any limit passed. */
async function readDocumentPart(archive: Buffer): Promise<Buffer> {
  if (archive.length > byteLimit("CV_DOCX_MAX_BYTES", DEFAULT_MAX_ARCHIVE_BYTES)) unreadable();
  const part = (await JSZip.loadAsync(archive)).file(DOCUMENT_PART) ?? unreadable();
  // jszip resolves `..` and `.` in names, so a later `word/x/../document.xml` would take this entry's place.
  if (part.unsafeOriginalName !== DOCUMENT_PART) unreadable();
  const chunks: Buffer[] = [];
  await inflateEntry(part, byteLimit("CV_DOCX_TEXT_MAX_BYTES", DEFAULT_MAX_DOCUMENT_BYTES), (chunk) =>
    chunks.push(chunk)
  );
  return Buffer.concat(chunks);
}

/** Elements whose content is a previous revision (deleted text, the old place of moved text) or a duplicate rendering of other content. */
const SKIPPED_ELEMENTS = new Set(["w:pPrChange", "w:del", "w:moveFrom", "w:tabs", "mc:Fallback"]);

function trimTrailingBreaks(line: string): string {
  let end = line.length;
  while (line[end - 1] === "\n") end--;
  return line.slice(0, end);
}

function documentXmlToText(xml: string): string {
  const lines: string[] = [];
  const open: { text: string; bullet: boolean }[] = [];
  let skipped = 0;
  let inText = false;
  let bodySeen = false;
  readStrictXml(xml, {
    open(name, attributes, path) {
      if (path.length === 1 && name !== "w:document") throw new Error(UNREADABLE);
      if (path.length === 2 && name === "w:body") bodySeen = true;
      const paragraph = open[open.length - 1];
      if (SKIPPED_ELEMENTS.has(name)) skipped++;
      else if (skipped) return;
      else if (name === "w:p") open.push({ text: "", bullet: false });
      else if (!paragraph) return;
      else if (name === "w:t") inText = true;
      else if (name === "w:tab") paragraph.text += "\t";
      else if (name === "w:br" || name === "w:cr") paragraph.text += "\n";
      // numId 0 is Word's way of switching numbering off.
      else if (name === "w:numId") paragraph.bullet = attributes.get("w:val") !== "0";
    },
    close(name) {
      if (SKIPPED_ELEMENTS.has(name)) skipped--;
      else if (skipped) return;
      else if (name === "w:t") inText = false;
      else if (name === "w:p") {
        const done = open.pop();
        if (done?.text.trim()) lines.push(done.bullet ? BULLET_MARK + done.text : done.text);
      }
    },
    text(value) {
      const paragraph = open[open.length - 1];
      if (inText && paragraph && !skipped) paragraph.text += value;
    },
  });
  if (!bodySeen) throw new Error(UNREADABLE);
  return lines.map(trimTrailingBreaks).join("\n");
}

/**
 * Rejects with one generic error, never quoting the file, when the input is not
 * a readable .docx: too large, not a zip, without a document part, or with a
 * document part that does not inflate to its declared size or is not
 * well-formed UTF-8 XML.
 */
export async function docxToText(buffer: Buffer): Promise<string> {
  try {
    const part = await readDocumentPart(buffer);
    return documentXmlToText(new TextDecoder("utf-8", { fatal: true }).decode(part));
  } catch {
    throw new Error(UNREADABLE);
  }
}
