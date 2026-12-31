/**
 * Plain text of a .docx, synchronously: paragraphs in order, tabs kept, list
 * items marked. Reads the zip with node:zlib because jszip has no sync API.
 */
import { inflateRawSync } from "node:zlib";
import { getEnvNumber } from "../../../../lib/env";

const DOCUMENT_PART = "word/document.xml";
const END_OF_DIRECTORY_SIGNATURE = 0x06054b50;
const DIRECTORY_ENTRY_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const END_OF_DIRECTORY_BYTES = 22;
const MAX_ZIP_COMMENT_BYTES = 0xffff;
const ENCRYPTED_FLAG = 1;
const STORED = 0;
const DEFLATED = 8;
const DEFAULT_MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const BULLET_MARK = "• ";
const UNREADABLE = "Could not read .docx file";

function findEndOfDirectory(zip: Buffer): number {
  const lowest = Math.max(0, zip.length - END_OF_DIRECTORY_BYTES - MAX_ZIP_COMMENT_BYTES);
  for (let at = zip.length - END_OF_DIRECTORY_BYTES; at >= lowest; at--) {
    if (zip.readUInt32LE(at) === END_OF_DIRECTORY_SIGNATURE) return at;
  }
  throw new Error(UNREADABLE);
}

/** Buffer reads past the end throw, which the caller turns into the same generic error. */
function readZipEntry(zip: Buffer, name: string, maxBytes: number): Buffer {
  const end = findEndOfDirectory(zip);
  const entries = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  for (let i = 0; i < entries; i++) {
    if (zip.readUInt32LE(at) !== DIRECTORY_ENTRY_SIGNATURE) break;
    const nameLength = zip.readUInt16LE(at + 28);
    const next = at + 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    if (zip.toString("utf8", at + 46, at + 46 + nameLength) !== name) {
      at = next;
      continue;
    }
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const compressedSize = zip.readUInt32LE(at + 20);
    const local = zip.readUInt32LE(at + 42);
    if (flags & ENCRYPTED_FLAG || zip.readUInt32LE(local) !== LOCAL_HEADER_SIGNATURE) break;
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    if (start + compressedSize > zip.length) break;
    const data = zip.subarray(start, start + compressedSize);
    if (method === DEFLATED) return inflateRawSync(data, { maxOutputLength: maxBytes });
    if (method === STORED && data.length <= maxBytes) return data;
    break;
  }
  throw new Error(UNREADABLE);
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeXmlText(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    if (entity[0] !== "#") return XML_ENTITIES[entity];
    const code = entity[1] === "x" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    return String.fromCodePoint(code);
  });
}

/** Elements whose content is a previous revision or a duplicate rendering of other content. */
const SKIPPED_ELEMENTS = new Set(["w:pPrChange", "w:del", "w:tabs", "mc:Fallback"]);

function documentXmlToText(xml: string): string {
  const lines: string[] = [];
  const open: { text: string; bullet: boolean }[] = [];
  let skipped = 0;
  let inText = false;
  for (const token of xml.matchAll(/<(\/?)([\w:]+)([^>]*?)(\/?)>|([^<]+)/g)) {
    const [, closing, tag, attributes, selfClosing, text] = token;
    const paragraph = open[open.length - 1];
    if (text !== undefined) {
      if (inText && paragraph && !skipped) paragraph.text += decodeXmlText(text);
    } else if (SKIPPED_ELEMENTS.has(tag)) {
      if (!selfClosing) skipped += closing ? -1 : 1;
    } else if (skipped) {
      continue;
    } else if (tag === "w:p") {
      if (closing) {
        const done = open.pop();
        if (done?.text.trim()) lines.push(done.bullet ? BULLET_MARK + done.text : done.text);
      } else if (!selfClosing) {
        open.push({ text: "", bullet: false });
      }
    } else if (!paragraph) {
      continue;
    } else if (tag === "w:t") {
      inText = !closing && !selfClosing;
    } else if (tag === "w:tab") {
      paragraph.text += "\t";
    } else if (tag === "w:br" || tag === "w:cr") {
      paragraph.text = `${paragraph.text}\n`;
    } else if (tag === "w:numId") {
      // numId 0 is Word's way of switching numbering off.
      paragraph.bullet = !/w:val="0"/.test(attributes);
    }
  }
  return lines.map((line) => line.replace(/\n+$/, "")).join("\n");
}

/** Throws a generic error on a truncated, encrypted, oversized or non-.docx input. */
export function docxToText(buffer: Buffer): string {
  const maxBytes = Math.max(1, getEnvNumber("CV_DOCX_TEXT_MAX_BYTES", DEFAULT_MAX_DOCUMENT_BYTES));
  try {
    return documentXmlToText(readZipEntry(buffer, DOCUMENT_PART, maxBytes).toString("utf8"));
  } catch {
    throw new Error(UNREADABLE);
  }
}
