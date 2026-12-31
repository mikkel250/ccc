/**
 * Plain text of a .docx, synchronously: paragraphs in order, tabs kept, list
 * items marked. Reads the zip with node:zlib because jszip has no sync API.
 */
import { crc32, inflateRawSync } from "node:zlib";
import { getEnvNumber } from "../../../../lib/env";
import { readXml } from "./xml-reader";

const DOCUMENT_PART = "word/document.xml";
const END_OF_DIRECTORY_SIGNATURE = 0x06054b50;
const DIRECTORY_ENTRY_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const END_OF_DIRECTORY_BYTES = 22;
const DIRECTORY_ENTRY_BYTES = 46;
const LOCAL_HEADER_BYTES = 30;
const MAX_ZIP_COMMENT_BYTES = 0xffff;
/** Encrypted, strongly encrypted, or local header masked. */
const ENCRYPTION_FLAGS = 0x0001 | 0x0040 | 0x2000;
/** Sizes and CRC follow the data, so the local header cannot be compared. */
const DATA_DESCRIPTOR_FLAG = 0x0008;
const ZIP64_EXTRA_ID = 0x0001;
const ZIP64_COUNT = 0xffff;
const ZIP64_VALUE = 0xffffffff;
const STORED = 0;
const DEFLATED = 8;
const DEFAULT_MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const BULLET_MARK = "• ";
const UNREADABLE = "Could not read .docx file";

function unreadable(): never {
  throw new Error(UNREADABLE);
}

function findEndOfDirectory(zip: Buffer): number {
  const lowest = Math.max(0, zip.length - END_OF_DIRECTORY_BYTES - MAX_ZIP_COMMENT_BYTES);
  for (let at = zip.length - END_OF_DIRECTORY_BYTES; at >= lowest; at--) {
    if (
      zip.readUInt32LE(at) === END_OF_DIRECTORY_SIGNATURE &&
      at + END_OF_DIRECTORY_BYTES + zip.readUInt16LE(at + 20) === zip.length
    ) {
      return at;
    }
  }
  return unreadable();
}

function hasZip64Extra(extra: Buffer): boolean {
  for (let at = 0; at + 4 <= extra.length; at += 4 + extra.readUInt16LE(at + 2)) {
    if (extra.readUInt16LE(at) === ZIP64_EXTRA_ID) return true;
  }
  return false;
}

interface DirectoryEntry {
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  localOffset: number;
  extra: Buffer;
}

/** The one central-directory entry called `name`; the whole directory must add up. */
function findEntry(zip: Buffer, name: Buffer): { entry: DirectoryEntry; directoryStart: number } {
  const end = findEndOfDirectory(zip);
  const entries = zip.readUInt16LE(end + 10);
  const directoryStart = zip.readUInt32LE(end + 16);
  // A ZIP64 archive puts its own records between the directory and this one, or stores markers here.
  if (
    zip.readUInt16LE(end + 4) !== 0 ||
    zip.readUInt16LE(end + 6) !== 0 ||
    zip.readUInt16LE(end + 8) !== entries ||
    entries === ZIP64_COUNT ||
    directoryStart + zip.readUInt32LE(end + 12) !== end
  ) {
    unreadable();
  }
  let entry: DirectoryEntry | undefined;
  let at = directoryStart;
  for (let i = 0; i < entries; i++) {
    if (at + DIRECTORY_ENTRY_BYTES > end || zip.readUInt32LE(at) !== DIRECTORY_ENTRY_SIGNATURE) unreadable();
    const nameEnd = at + DIRECTORY_ENTRY_BYTES + zip.readUInt16LE(at + 28);
    const extraEnd = nameEnd + zip.readUInt16LE(at + 30);
    const next = extraEnd + zip.readUInt16LE(at + 32);
    if (next > end) unreadable();
    if (zip.subarray(at + DIRECTORY_ENTRY_BYTES, nameEnd).equals(name)) {
      if (entry) unreadable();
      entry = {
        flags: zip.readUInt16LE(at + 8),
        method: zip.readUInt16LE(at + 10),
        crc: zip.readUInt32LE(at + 16),
        compressedSize: zip.readUInt32LE(at + 20),
        size: zip.readUInt32LE(at + 24),
        localOffset: zip.readUInt32LE(at + 42),
        extra: zip.subarray(nameEnd, extraEnd),
      };
    }
    at = next;
  }
  if (at !== end || !entry) return unreadable();
  return { entry, directoryStart };
}

/**
 * The verified bytes of one entry: both headers agree, and the data has the
 * declared length and CRC. Buffer reads past the end throw, which the caller
 * turns into the same generic error.
 */
function readZipEntry(zip: Buffer, name: string, maxBytes: number): Buffer {
  const nameBytes = Buffer.from(name);
  const { entry, directoryStart } = findEntry(zip, nameBytes);
  const { flags, method, crc, compressedSize, size, localOffset: local } = entry;
  if (
    flags & ENCRYPTION_FLAGS ||
    (method !== STORED && method !== DEFLATED) ||
    [compressedSize, size, local].includes(ZIP64_VALUE) ||
    hasZip64Extra(entry.extra) ||
    size > maxBytes ||
    local + LOCAL_HEADER_BYTES > directoryStart ||
    zip.readUInt32LE(local) !== LOCAL_HEADER_SIGNATURE
  ) {
    unreadable();
  }
  const nameEnd = local + LOCAL_HEADER_BYTES + zip.readUInt16LE(local + 26);
  const start = nameEnd + zip.readUInt16LE(local + 28);
  const headerBits = ENCRYPTION_FLAGS | DATA_DESCRIPTOR_FLAG;
  if (
    (zip.readUInt16LE(local + 6) & headerBits) !== (flags & DATA_DESCRIPTOR_FLAG) ||
    zip.readUInt16LE(local + 8) !== method ||
    !zip.subarray(local + LOCAL_HEADER_BYTES, nameEnd).equals(nameBytes) ||
    start + compressedSize > directoryStart ||
    hasZip64Extra(zip.subarray(nameEnd, start))
  ) {
    unreadable();
  }
  if (
    !(flags & DATA_DESCRIPTOR_FLAG) &&
    (zip.readUInt32LE(local + 14) !== crc ||
      zip.readUInt32LE(local + 18) !== compressedSize ||
      zip.readUInt32LE(local + 22) !== size)
  ) {
    unreadable();
  }
  const data = zip.subarray(start, start + compressedSize);
  const content = method === STORED ? data : inflateRawSync(data, { maxOutputLength: maxBytes });
  if (content.length !== size || crc32(content) !== crc) unreadable();
  return content;
}

/** Elements whose content is a previous revision or a duplicate rendering of other content. */
const SKIPPED_ELEMENTS = new Set(["w:pPrChange", "w:del", "w:tabs", "mc:Fallback"]);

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
  readXml(xml, {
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

/** Throws a generic error on a truncated, encrypted, oversized, malformed or non-.docx input. */
export function docxToText(buffer: Buffer): string {
  const maxBytes = Math.max(1, getEnvNumber("CV_DOCX_TEXT_MAX_BYTES", DEFAULT_MAX_DOCUMENT_BYTES));
  try {
    const part = readZipEntry(buffer, DOCUMENT_PART, maxBytes);
    return documentXmlToText(new TextDecoder("utf-8", { fatal: true }).decode(part));
  } catch {
    throw new Error(UNREADABLE);
  }
}
