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
  | { kind: "experience"; roles: PrintableRole[] }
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

/** Hyperlink targets: characters Markdown also uses are ordinary in a URL. */
const LINK_FIELDS = new Set(["url", "linkUrl"]);

// None of these may backtrack: they run over model-written text.
const CONTROL_EXCEPT_TAB = /[^\P{Cc}\t]/u;
/** `[...]` and `{...}`: fact ids and placeholders when they hold a letter. */
const BRACKETED = /\[[^\[\]]*\]|\{[^{}]*\}/g;
/** `<company>`, but not `Result<T>` or `<100 ms`. */
const ANGLE_PLACEHOLDER = /(?<![\p{L}\p{N}_])<\/?\p{L}[^<>]*>/u;
const BACKTICK = /`/;
const MARKDOWN = [
  /\*\*/,
  /(?<![\p{L}\p{N}*])\*(?=[^\s*])[^*]*(?<=[^\s*])\*(?![\p{L}\p{N}*])/u,
  /(?<![\p{L}\p{N}_])_{1,3}(?=[^\s_])[^_]*(?<=[^\s_])_{1,3}(?![\p{L}\p{N}_])/u,
  /^\s*#/,
  /\]\(/,
];

function isArtifact(value: string, isLink: boolean): boolean {
  return (
    CONTROL_EXCEPT_TAB.test(value) ||
    (value.match(BRACKETED) ?? []).some((token) => /\p{L}/u.test(token)) ||
    ANGLE_PLACEHOLDER.test(value) ||
    BACKTICK.test(value) ||
    (!isLink && MARKDOWN.some((pattern) => pattern.test(value)))
  );
}

/**
 * Copy of `doc` with tabs turned into spaces. Throws on a citation, placeholder,
 * Markdown or control character left in any string: stripping it would hide
 * that the writer failed. The error names the field, never its text.
 */
export function toPrintableText<T>(doc: T): T {
  const visit = (value: unknown, path: string, isLink: boolean): unknown => {
    if (typeof value === "string") {
      if (isArtifact(value, isLink)) throw new Error(`Could not build .docx: unprintable text at ${path}`);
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
