/**
 * Strict XML reader for the two documents this module parses: a .docx body and
 * poppler's bbox output. One pass by index, so no input can make it backtrack;
 * anything not well formed throws instead of yielding part of a document.
 */

export interface XmlHandlers {
  /** `path` holds the open element names, the new one last. */
  open(name: string, attributes: Map<string, string>, path: readonly string[]): void;
  close(name: string): void;
  text(value: string): void;
}

const MALFORMED = "Malformed XML";
const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
/** Characters XML 1.0 forbids anywhere in a document. */
const FORBIDDEN_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;
const NAME_END = " \t\r\n/>=<\"'&";
const WHITESPACE = " \t\r\n";

function fail(): never {
  throw new Error(MALFORMED);
}

function entityValue(entity: string): string {
  if (Object.hasOwn(NAMED_ENTITIES, entity)) return NAMED_ENTITIES[entity];
  const digits = /^#(x[0-9a-fA-F]+|\d+)$/.exec(entity)?.[1] ?? fail();
  const code = digits[0] === "x" ? parseInt(digits.slice(1), 16) : parseInt(digits, 10);
  const value = String.fromCodePoint(code);
  return FORBIDDEN_CHARACTER.test(value) ? fail() : value;
}

function decodeEntities(raw: string): string {
  let out = "";
  let from = 0;
  for (let at = raw.indexOf("&"); at >= 0; at = raw.indexOf("&", from)) {
    const end = raw.indexOf(";", at);
    if (end < 0) fail();
    out += raw.slice(from, at) + entityValue(raw.slice(at + 1, end));
    from = end + 1;
  }
  return out + raw.slice(from);
}

/** Index after the first `terminator` at or past `from`. */
function skipPast(xml: string, terminator: string, from: number): number {
  const at = xml.indexOf(terminator, from);
  return at < 0 ? fail() : at + terminator.length;
}

function skipWhitespace(xml: string, at: number): number {
  while (at < xml.length && WHITESPACE.includes(xml[at])) at++;
  return at;
}

function nameEnd(xml: string, from: number): number {
  let at = from;
  while (at < xml.length && !NAME_END.includes(xml[at])) at++;
  return at === from ? fail() : at;
}

/** Reads the attributes and closing bracket of the start tag whose name ends at `from`. */
function readTagRest(
  xml: string,
  from: number
): { attributes: Map<string, string>; selfClosing: boolean; next: number } {
  const attributes = new Map<string, string>();
  let at = from;
  for (;;) {
    const afterSpace = skipWhitespace(xml, at);
    if (xml[afterSpace] === ">") return { attributes, selfClosing: false, next: afterSpace + 1 };
    if (xml.startsWith("/>", afterSpace)) return { attributes, selfClosing: true, next: afterSpace + 2 };
    if (afterSpace === at) fail();
    const end = nameEnd(xml, afterSpace);
    const name = xml.slice(afterSpace, end);
    const equals = skipWhitespace(xml, end);
    if (xml[equals] !== "=") fail();
    const quoteAt = skipWhitespace(xml, equals + 1);
    const quote = xml[quoteAt];
    if (quote !== '"' && quote !== "'") fail();
    at = skipPast(xml, quote, quoteAt + 1);
    const value = xml.slice(quoteAt + 1, at - 1);
    if (value.includes("<") || attributes.has(name)) fail();
    attributes.set(name, decodeEntities(value));
  }
}

/** Throws on any input that is not one complete, well formed document. */
export function readXml(xml: string, handlers: XmlHandlers): void {
  if (FORBIDDEN_CHARACTER.test(xml)) fail();
  const path: string[] = [];
  let rootSeen = false;
  let at = xml.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (at < xml.length) {
    if (xml[at] !== "<") {
      const found = xml.indexOf("<", at);
      const end = found < 0 ? xml.length : found;
      if (path.length) handlers.text(decodeEntities(xml.slice(at, end)));
      else if (skipWhitespace(xml, at) < end) fail();
      at = end;
    } else if (xml.startsWith("<?", at)) {
      at = skipPast(xml, "?>", at + 2);
    } else if (xml.startsWith("<!--", at)) {
      at = skipPast(xml, "-->", at + 4);
    } else if (xml.startsWith("<![CDATA[", at)) {
      if (!path.length) fail();
      const next = skipPast(xml, "]]>", at + 9);
      handlers.text(xml.slice(at + 9, next - 3));
      at = next;
    } else if (xml.startsWith("<!DOCTYPE", at)) {
      // poppler writes one before the root. An internal subset could define entities: refused.
      if (rootSeen) fail();
      const next = skipPast(xml, ">", at);
      if (xml.slice(at, next).includes("[")) fail();
      at = next;
    } else if (xml[at + 1] === "/") {
      const end = nameEnd(xml, at + 2);
      const name = xml.slice(at + 2, end);
      const bracket = skipWhitespace(xml, end);
      if (xml[bracket] !== ">" || path.pop() !== name) fail();
      handlers.close(name);
      at = bracket + 1;
    } else {
      const end = nameEnd(xml, at + 1);
      const name = xml.slice(at + 1, end);
      if (name.startsWith("!") || (rootSeen && !path.length)) fail();
      const { attributes, selfClosing, next } = readTagRest(xml, end);
      rootSeen = true;
      path.push(name);
      handlers.open(name, attributes, path);
      if (selfClosing) {
        path.pop();
        handlers.close(name);
      }
      at = next;
    }
  }
  if (!rootSeen || path.length) fail();
}
