/**
 * Shared contracts for the multi-step CV pipeline (plan -> write -> check ->
 * review -> revise -> render). Every module in this folder codes against these
 * types; see docs/plans/2026-12-31-001-feat-cv-pipeline-plan.md.
 *
 * Privacy: fact text, draft text and reviewer notes are private. Only ids,
 * codes, counts and timings may be logged or traced.
 */

// ---------------------------------------------------------------------------
// Pack: the private source of truth, loaded from CV_PACK_DIR
// ---------------------------------------------------------------------------

/**
 * Where a fact may be used.
 * - `role:<roleId>`: only under that experience entry (or the summary/letter).
 * - `project:<roleId>.<subroleId>`: only under that named project in the role.
 * - `side:<projectId>`: a standalone project entry.
 * - `global`: anywhere (skills, education, career-story lines).
 */
export type FactScope = string;

export interface Fact {
  /**
   * Opaque, safe to log. e.g. `e1.b4`, `e0.s3.b2`, `e1.blurb`, `p2.b1`, `sk3`, `ed1`, and for fact files
   * `d.nl.57` (slug declared in the manifest) or `d2.57` (file position). Never built from a file name.
   */
  id: string;
  scope: FactScope;
  /** Verbatim source text. Private. */
  text: string;
  kind: "bullet" | "blurb" | "heading" | "skill" | "education" | "certification" | "summary" | "doc";
  /** Heading trail for doc facts (context for the planner). */
  section?: string;
  /** Operator note attached to the source entry (e.g. "only when the JD asks for X"). Shown to planner and writer, never printed. */
  note?: string;
}

export interface PackSubrole {
  id: string; // e.g. "e0.s3"
  heading: string;
  note?: string;
  factIds: string[];
}

export interface PackRole {
  id: string; // e.g. "e1"
  /** Title line exactly as the master CV has it (separator normalised, no em dash). */
  title: string;
  location?: string;
  /** Source dates, e.g. "Mar 2019 - Jun 2022". */
  dates: string;
  /** Years only, e.g. "2023 – 2025", "2023", "2025 – Present". Derived in code. */
  years: string;
  blurbFactId?: string;
  factIds: string[];
  subroles: PackSubrole[];
}

export interface PackSideProject {
  id: string; // e.g. "p2"
  name: string;
  linkLabel?: string;
  linkUrl?: string;
  factIds: string[];
}

export interface PackSkillGroup {
  id: string; // e.g. "sk3"
  category: string;
  items: string[];
}

export interface PackContact {
  location: string;
  phone: string;
  email: string;
  links: { label: string; url: string }[];
}

export type BannedRuleKind = "phrase" | "claim" | "client";

export interface BannedRule {
  id: string;
  kind: BannedRuleKind;
  /** Case-insensitive regular expression source. */
  pattern: string;
  /** Human reason shown to the reviser. May quote private text; never log. */
  reason: string;
  /** Set for a rule from a fact file tied to one role or project: it applies only to lines citing a fact of that scope. */
  scope?: FactScope;
}

export interface PackExample {
  /**
   * The example's folder name. Private: it can name an employer or client. The pipeline needs it to pick
   * and exclude examples, but it must never be logged, traced or put in an error, id or `where` path.
   */
  name: string;
  /** Plain text of the finished CV (style reference only, never a fact source). */
  cvText: string;
  letterText?: string;
  /** Job description the example was written for, when saved. */
  jdText?: string;
}

export interface Pack {
  name: string;
  contact: PackContact;
  roles: PackRole[];
  sideProjects: PackSideProject[];
  skills: PackSkillGroup[];
  education: { id: string; text: string }[];
  certifications: { id: string; text: string }[];
  /** Every citable fact by id. */
  facts: Record<string, Fact>;
  /** Free-text guides handed to the model verbatim. Private. */
  guides: {
    voice: string;
    story: string;
    /** "Don't say" and "claims to avoid" lines collected from every doc, then one line per private client name. */
    avoid: string[];
    /**
     * The never-say line of each `clientNames` entry, also in `avoid`. Kept apart for the verify step, which
     * gets no style rule but must fail a line that names a client. Private: never logged.
     */
    privateNames: string[];
  };
  banned: BannedRule[];
  examples: PackExample[];
  /** Name of the example used for craft when none is close to the job. From the manifest. */
  referenceExample?: string;
}

// ---------------------------------------------------------------------------
// Role kinds: one small config file per kind of job (config/cv/role-kinds/*.json)
// ---------------------------------------------------------------------------

export type CvSectionId = "summary" | "experience" | "projects" | "skills" | "education" | "certifications";

export interface RoleKind {
  id: string;
  label: string;
  /** How to recognise this kind of job. Shown to the planner. */
  describes: string;
  /** What leads the CV and letter. Shown to the planner and writer. */
  lead: string;
  /** What shrinks or goes. Shown to the planner and writer. */
  condense: string;
  /** Heading for the experience section. Default "Experience". */
  experienceHeading?: string;
  /**
   * When set, roles the plan marks `additional` print in a second experience
   * section under this heading, straight after the first (e.g. "Additional Experience").
   */
  additionalExperienceHeading?: string;
  /**
   * Contact links to include, each named by its exact label or by the site
   * its target goes to (the host without `www.` and the final suffix:
   * `LinkedIn` keeps a link to `linkedin.com/...`). A label that is itself an
   * address is read as one only when the link has no target. Case-insensitive.
   * Omitted means all, [] means none.
   */
  contactLinkLabels?: string[];
  /** Sections never printed for this kind. */
  omitSections: CvSectionId[];
  sectionOrder: CvSectionId[];
  maxCvPages: number;
  /** Soft target for the whole CV, in words. */
  targetCvWords: number;
  /** Soft target for the letter body, in words. */
  targetLetterWords: number;
}

// ---------------------------------------------------------------------------
// Plan (step 1)
// ---------------------------------------------------------------------------

export type RoleTreatment = "full" | "condensed" | "line" | "omit";

export interface PlanNeed {
  need: string;
  /** Best evidence for this need. */
  factIds: string[];
}

export interface Plan {
  roleKind: string;
  company: string;
  jobTitle: string;
  /** Title line under the name. */
  headline: string;
  needs: PlanNeed[];
  /** What the top third of page 1 must establish. */
  leadWith: string;
  /**
   * `additional`: print under the role kind's additional-experience heading
   * (ignored when the kind has none).
   */
  roles: { roleId: string; treatment: RoleTreatment; subroleIds?: string[]; additional?: boolean; reason?: string }[];
  sideProjectIds: string[];
  /** Every fact the writer may use. */
  factIds: string[];
  leaveOut: string[];
  /** Honest gaps against the JD. Reported to the operator, never printed. */
  gaps: string[];
  /** Does the JD ask for AI-assisted development? Gates AI-coding-tool mentions. */
  jdAsksForAiCoding: boolean;
  example: { name: string | null; close: boolean };
  letterAngle: string;
}

// ---------------------------------------------------------------------------
// Draft (steps 2 and 5). Every claim carries the ids of the facts behind it.
// ---------------------------------------------------------------------------

export interface DraftLine {
  text: string;
  factIds: string[];
  /** 1 (first to cut) to 5 (must stay: never cut). Used by the layout step. */
  priority?: number;
}

export interface DraftProject {
  subroleId: string;
  heading: DraftLine;
  /** Optional comma-separated technology line under the heading. */
  tech?: DraftLine;
  bullets: DraftLine[];
}

export interface DraftRole {
  roleId: string;
  /** One-line description under the job. */
  blurb?: DraftLine;
  projects?: DraftProject[];
  bullets?: DraftLine[];
}

export interface DraftSideProject {
  projectId: string;
  bullets: DraftLine[];
}

export interface DraftSkillGroup {
  category: string;
  items: string[];
}

export interface DraftCv {
  headline: string;
  summary: DraftLine;
  roles: DraftRole[];
  sideProjects: DraftSideProject[];
  skills: DraftSkillGroup[];
  educationIds: string[];
  certificationIds: string[];
}

export interface DraftLetter {
  greeting: string;
  paragraphs: DraftLine[];
  closing: string;
}

export interface Draft {
  cv: DraftCv;
  letter?: DraftLetter;
  /** Short recruiter reply (inbox worker only). */
  reply?: DraftLine;
}

// ---------------------------------------------------------------------------
// Checks (step 3), review (step 4), layout (step 6)
// ---------------------------------------------------------------------------

export type IssueSeverity = "error" | "warn";

export type IssueCode =
  | "unknown_fact_id"
  | "fact_scope_mismatch"
  | "fact_not_in_plan"
  | "missing_fact_ids"
  | "number_untraced"
  | "year_untraced"
  | "term_untraced"
  | "qualifier_dropped"
  | "status_qualifier_missing"
  | "absolute_unsupported"
  | "banned_phrase"
  | "banned_claim"
  | "client_name"
  | "conditional_topic"
  | "first_person_in_bullet"
  | "skill_untraced"
  | "unknown_role"
  | "unknown_id"
  | "structure"
  | "cv_over_page_limit"
  | "letter_over_page_limit"
  | "orphan_line"
  | "cv_under_target"
  | "layout_unverified"
  | "review_unresolved"
  | "claim_unsupported"
  | "step_failed";

export interface Issue {
  code: IssueCode;
  severity: IssueSeverity;
  /** Location path, safe to log: `cv.summary`, `cv.e1.b2`, `cv.e0.s3.heading`, `letter.p3`, `cv.skills.2`, `layout.cv`. */
  where: string;
  /** Explanation for the reviser and the operator. May quote private text; never log. */
  message: string;
}

export const REVIEW_PROBLEM_KINDS = ["overclaim", "generic", "weak_top", "mismatch", "avoid_list", "voice", "other"] as const;
export type ReviewProblemKind = (typeof REVIEW_PROBLEM_KINDS)[number];

export interface ReviewProblem {
  where: string;
  kind: ReviewProblemKind;
  /** The exact words at fault. */
  quote: string;
  problem: string;
  fix?: string;
}

/** A line the verify step judged to say more than the facts it cites. */
export interface UnsupportedLine {
  where: string;
  /** The words that go beyond the evidence. May be empty. */
  quote: string;
  reason: string;
}

/** One line as the repair step rewrote it: the label of the line it replaces, and what stands there instead. */
export interface LineReplacement {
  where: string;
  text: string;
  factIds: string[];
}

export interface PdfInspection {
  pages: number;
  /**
   * Lines holding a single short word at the end of a paragraph. `paragraph`
   * is the whole paragraph as printed, words joined by single spaces, without
   * a leading bullet glyph: it is how the line of the draft is found again.
   */
  orphans: { page: number; text: string; paragraph: string }[];
  /** Number of text lines on the last page. */
  lastPageLines: number;
}

// ---------------------------------------------------------------------------
// Telemetry and result
// ---------------------------------------------------------------------------

export type PipelineStepName = "plan" | "write" | "review" | "revise" | "trim" | "verify" | "repair";

export interface StepTelemetry {
  step: PipelineStepName;
  model: string;
  attempt: number;
  outcome: "ok" | "usage_limit" | "timeout" | "bad_output" | "error";
  ms: number;
  promptTokens: number;
  completionTokens: number;
  /** Cost reported by the provider, else estimated from the price table. API-equivalent for subscription runs. */
  estCostUsd: number;
}

export interface RenderedDocument {
  docxBase64: string;
  pdfBase64?: string;
  pages?: number;
}

export type ApplicationStatus = "ready" | "needs_review";

export interface CvPipelineInput {
  jobDescription: string;
  company?: string;
  role?: string;
  /** Operator-supplied research about the company. The letter may use it. */
  research?: string;
  /** Force a role kind instead of letting the planner choose. */
  roleKind?: string;
  /** Example names withheld from the writer (used when testing a JD that has a finished example). */
  excludeExamples?: string[];
  wantLetter: boolean;
  wantReply: boolean;
  wantPdf: boolean;
  signal?: AbortSignal;
}

export interface CvPipelineSuccess {
  ok: true;
  status: ApplicationStatus;
  /** Why the result needs review (errors) plus non-blocking warnings. */
  issues: Issue[];
  cv: RenderedDocument;
  letter?: RenderedDocument;
  /** Letter as plain text / light markdown, for clients that show it inline. */
  letterText?: string;
  replyText?: string;
  /** Master-schema-shaped CV JSON without fact ids. */
  curatedJson: unknown;
  gaps: string[];
  /** Reviewer problems that remain after the one revision, plus example-choice notes. */
  reviewerNotes: string[];
  roleKind: string;
  exampleUsed: string | null;
  steps: StepTelemetry[];
  totals: { ms: number; promptTokens: number; completionTokens: number; estCostUsd: number };
}

export interface CvPipelineFailure {
  ok: false;
  /** Safe, generic error text. */
  error: string;
  /** 422 for bad model output that never became a draft, 503 for provider or pack unavailability. */
  status: 422 | 503;
  steps: StepTelemetry[];
}

export type CvPipelineResult = CvPipelineSuccess | CvPipelineFailure;
