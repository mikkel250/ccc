/**
 * What the .docx builders print: final text only, fact ids already stripped.
 * `assemble.ts` produces these from a draft and the pack. Every string passes
 * `toPrintableText` on its way into a document.
 */

export interface PrintableLink {
  label: string;
  url: string;
}

export interface PrintableProject {
  heading: string;
  /** Comma-separated technology line under the heading. */
  tech?: string;
  bullets: string[];
}

export interface PrintableRole {
  /** "Job title, Employer": the part before the first comma prints bold. */
  title: string;
  years: string;
  blurb?: string;
  projects: PrintableProject[];
  /** Bullets of the role itself; printed before any named project. */
  bullets: string[];
}

export interface PrintableSideProject {
  name: string;
  linkLabel?: string;
  linkUrl?: string;
  bullets: string[];
}

export interface PrintableSkillGroup {
  category: string;
  items: string[];
}

export type PrintableSection =
  /** `heading` replaces "Experience", so a CV can hold several experience sections under different headings. */
  | { kind: "experience"; heading?: string; roles: PrintableRole[] }
  | { kind: "projects"; projects: PrintableSideProject[] }
  | { kind: "skills"; groups: PrintableSkillGroup[] }
  | { kind: "education"; lines: string[] }
  | { kind: "certifications"; lines: string[] };

export interface PrintableCv {
  name: string;
  headline: string;
  /** Location, phone and email, already joined with a spaced vertical bar. */
  contactLine: string;
  links: PrintableLink[];
  summary: string;
  /** In print order. */
  sections: PrintableSection[];
}

export interface PrintableLetter {
  name: string;
  contactLine: string;
  links: PrintableLink[];
  greeting: string;
  paragraphs: string[];
  closing: string;
  signature: string;
}

/**
 * Text as it prints on one line: every run of white space (line breaks
 * included) is one space, and there is none at either end. The answer parsers
 * and the assembler both use this, so the text a check or a model judges is
 * the text on the page.
 */
export function foldWhiteSpace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Words of a text, counted by the white space between them. */
export function countWords(text: string): number {
  return text.split(/\s+/).filter((word) => word !== "").length;
}

/** Hyperlink targets: checked as URLs, not as text. */
const LINK_FIELDS = new Set(["url", "linkUrl"]);

// None of these may backtrack: they run over model-written text.
const CONTROL_EXCEPT_TAB = /[^\P{Cc}\t]/u;
/** Square brackets and braces mark fact ids and placeholders; nested or unpaired ones do too. */
const BRACKET_OR_BRACE = /[[\]{}]/u;
/** A letter, digit, currency sign, opening quote or `(`; or `.`, `~`, `#`, `+` before a letter or digit; or `<` before a digit. */
const ALLOWED_START = /^(?:[\p{L}\p{N}\p{Sc}\p{Pi}"'„‚(]|[.~#+][\p{L}\p{N}]|<\p{N})/u;
const NUMBERED_ITEM = /^\p{N}+[.)]\s/u;
const EDGE_WHITESPACE = /^\s|\s$/u;
/** Inline Markdown and HTML delimiters. An underscore is legal only between two letters or digits. */
const INLINE_MARKUP = /[*`]|~~|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])|<[\p{L}\/!]|\]\(|!\[/u;
const HTTP_URL = /^https?:\/\/[^\s<>"{}|\\^`[\]]+$/iu;

export type UnprintableReason = "start" | "numbered" | "edge" | "markup" | "bracket";

/**
 * Every rule of the text-field contract (see `toPrintableText`) that a
 * non-empty value breaks, control characters aside. Empty: the builders print
 * it. The code check uses this to tell the reviser what to fix before a
 * document is built.
 */
export function unprintableReasons(value: string): UnprintableReason[] {
  return [
    ...(ALLOWED_START.test(value) ? [] : ["start" as const]),
    ...(NUMBERED_ITEM.test(value) ? ["numbered" as const] : []),
    ...(EDGE_WHITESPACE.test(value) ? ["edge" as const] : []),
    ...(INLINE_MARKUP.test(value) ? ["markup" as const] : []),
    ...(BRACKET_OR_BRACE.test(value) ? ["bracket" as const] : []),
  ];
}

function isPrintableText(value: string): boolean {
  return unprintableReasons(value).length === 0;
}

/** The character rule alone passes `https://?` and a port that is no number, so the URL must parse too. */
export function isPrintableLink(value: string): boolean {
  if (!HTTP_URL.test(value)) return false;
  try {
    const { protocol, hostname } = new URL(value);
    return (protocol === "http:" || protocol === "https:") && hostname !== "";
  } catch {
    return false;
  }
}

/**
 * Copy of `doc` with tabs turned into spaces. Throws when any string in it is
 * not fit to print as it stands: stripping or trimming would hide that the
 * writer failed. The error names the field, never its text.
 *
 * The contract for a text field (every string except the link fields):
 * - Empty is fine: nothing is printed.
 * - No control characters, line breaks included. A tab inside the text becomes a space.
 * - Start rule. The first character is a letter or digit of any script, an
 *   opening quote, `(` or a currency sign; or one of `.`, `~`, `#`, `+`
 *   immediately followed by a letter or digit (`.NET`, `~40%`, `#1`, `+1 415`);
 *   or `<` immediately followed by a digit (`<5 ms`). Anything else is refused,
 *   which closes every block-level Markdown form: list marks, block quotes,
 *   headings, rules, tables and indented code. A start that reads as a numbered
 *   list item (digits, `.` or `)`, a space) is refused too, a year included
 *   (`2019. Moved`; `3.5 years` is fine).
 * - No whitespace at either end.
 * - Inline rule. Refused anywhere: `*`, a backtick, `~~`, `__`, an underscore
 *   that is not between two letters or digits (`_word_`; `max_tokens` is fine),
 *   `<` followed by a letter, `/` or `!`, `](` and `![`.
 * - No `[`, `]`, `{` or `}` anywhere: fact ids and placeholders.
 *
 * A link field (`url`, `linkUrl`) is empty or an http or https URL that parses,
 * names a host and has no whitespace, control character, quote, bracket, brace
 * or angle bracket.
 */
export function toPrintableText<T>(doc: T): T {
  const visit = (value: unknown, path: string, isLink: boolean): unknown => {
    if (typeof value === "string") {
      const printable =
        value === "" ||
        (!CONTROL_EXCEPT_TAB.test(value) && (isLink ? isPrintableLink(value) : isPrintableText(value)));
      if (!printable) throw new Error(`Could not build .docx: unprintable text at ${path}`);
      return value.replace(/\t+/g, " ");
    }
    if (Array.isArray(value)) return value.map((item, i) => visit(item, `${path}[${i}]`, isLink));
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        visit(item, path ? `${path}.${key}` : key, LINK_FIELDS.has(key)),
      ])
    );
  };
  return visit(doc, "", false) as T;
}
