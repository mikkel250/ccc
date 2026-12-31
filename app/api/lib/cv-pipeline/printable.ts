/**
 * What the .docx builders print: final text only, fact ids already stripped.
 * `assemble.ts` produces these from a draft and the pack.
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
