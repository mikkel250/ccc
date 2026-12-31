/**
 * XML reading for the two documents this pipeline parses: a .docx body and
 * poppler's bbox output. saxes does the parsing and reports every
 * well-formedness error; each one throws here, so a caller never acts on part
 * of a broken document. No DTD is read: the five predefined entities and
 * character references are the only references that resolve.
 */
import { SaxesParser } from "saxes";

export interface XmlHandlers {
  /** `path` holds the open element names, the new one last. */
  open(name: string, attributes: ReadonlyMap<string, string>, path: readonly string[]): void;
  close(name: string): void;
  /** Character data and CDATA inside the root element, possibly in several pieces. */
  text(value: string): void;
}

export interface XmlOptions {
  /** Accept a DOCTYPE that has no internal subset (poppler writes one). Default: any DOCTYPE is refused. */
  allowDoctype?: boolean;
}

const MALFORMED = "Malformed XML";
const UTF8 = /^utf-?8$/i;

function fail(): never {
  throw new Error(MALFORMED);
}

/** Throws on any input that is not one complete, well formed XML 1.0 document. Callers cap its size. */
export function readStrictXml(xml: string, handlers: XmlHandlers, options: XmlOptions = {}): void {
  const parser = new SaxesParser({ position: false });
  const path: string[] = [];
  parser.on("error", fail);
  // XML 1.1 would let control characters in; the text is decoded as UTF-8 before it gets here.
  parser.on("xmldecl", ({ version, encoding }) => {
    if (version !== "1.0" || (encoding !== undefined && !UTF8.test(encoding))) fail();
  });
  // An internal subset is where entities are declared.
  parser.on("doctype", (doctype) => {
    if (!options.allowDoctype || doctype.includes("[")) fail();
  });
  parser.on("opentag", (tag) => {
    path.push(tag.name);
    handlers.open(tag.name, new Map(Object.entries(tag.attributes)), path);
  });
  parser.on("closetag", (tag) => {
    path.pop();
    handlers.close(tag.name);
  });
  const text = (value: string) => {
    if (path.length) handlers.text(value);
  };
  parser.on("text", text);
  parser.on("cdata", text);
  parser.write(xml).close();
}
