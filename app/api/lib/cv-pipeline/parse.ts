/**
 * Turns a model's text answer into a validated `Plan`, `Draft`, list of
 * `ReviewProblem`, list of verdicts or list of `LineReplacement`. Model output is external data: nothing reaches the rest of
 * the pipeline without passing through here.
 *
 * Error text names the field or location at fault and never quotes the
 * answer, so it is safe to log.
 */
import { getEnvBoundedInt } from "../../../../lib/env";
import { extractStructuredJson } from "../eval-parse";
import { foldWhiteSpace } from "./printable";
import { normaliseText } from "./text-signals";
import { REVIEW_PROBLEM_KINDS } from "./types";
import type {
  Draft,
  DraftCv,
  DraftLetter,
  DraftLine,
  DraftProject,
  DraftRole,
  DraftSideProject,
  DraftSkillGroup,
  LineReplacement,
  Plan,
  PlanNeed,
  ReviewProblem,
  ReviewProblemKind,
  RoleTreatment,
  UnsupportedLine,
} from "./types";

export type ParseResult<T> = { ok: true; data: T } | { ok: false; error: string };

/** Thrown inside this module only; turned into a `ParseResult` at its edge. */
class ShapeError extends Error {}

function fail(where: string, expected: string): never {
  throw new ShapeError(`${where} must be ${expected}`);
}

type Fields = Map<string, unknown>;

function fieldsOf(value: unknown): Fields | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return new Map(Object.entries(value));
}

function object(value: unknown, where: string): Fields {
  return fieldsOf(value) ?? fail(where, "an object");
}

function list(value: unknown, where: string): unknown[] {
  return Array.isArray(value) ? value : fail(where, "a list");
}

function optionalList(value: unknown, where: string): unknown[] {
  return value === undefined || value === null ? [] : list(value, where);
}

function text(value: unknown, where: string): string {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : fail(where, "non-empty text");
}

/**
 * Text that prints on one line, read as the page will hold it. A model's
 * answer is folded here and nowhere later, so a verdict on a line, a
 * comparison of two lines and the printed line are all of the same string.
 */
function oneLine(value: unknown, where: string): string {
  return foldWhiteSpace(text(value, where));
}

function looseText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Strings only, trimmed, empties and repeats removed. */
function strings(value: unknown, where: string): string[] {
  const out = new Set<string>();
  for (const entry of optionalList(value, where)) {
    if (typeof entry !== "string") return fail(where, "a list of text");
    const trimmed = entry.trim();
    if (trimmed !== "") out.add(trimmed);
  }
  return [...out];
}

/**
 * The shape of every id the pack hands out (`e0.s1.b2`, `e1.blurb`, `d.notes.57`):
 * letters, digits, dots and hyphens. Ids are quoted in check messages and
 * prompts, so text of any other shape is refused here and never gets that far.
 */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]{0,119}$/;

function id(value: unknown, where: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return ID_PATTERN.test(trimmed) ? trimmed : fail(where, "an id made of letters, digits, dots and hyphens");
}

/** Ids only, repeats removed. */
function ids(value: unknown, where: string): string[] {
  const out = new Set<string>();
  for (const entry of optionalList(value, where)) out.add(id(entry, where));
  return [...out];
}

// ---------------------------------------------------------------------------
// Limits on an answer
// ---------------------------------------------------------------------------

/** Most an answer may hold. Checked before anything else reads it. */
export interface ParseLimits {
  /** Characters in the whole answer. */
  maxAnswerChars: number;
  /** Entries in any one list, and members in any one object. */
  maxListItems: number;
  /** Characters in any one text field or member name. */
  maxFieldChars: number;
  /** Fact ids one written line may cite. */
  maxCitationsPerLine: number;
  /** Written lines in one draft, wherever they sit, with each skill item counted as a line. */
  maxDraftLines: number;
  /** Fact ids all the lines of one draft may cite, added up. */
  maxDraftCitations: number;
}

/** A value that is not a whole number in range throws. */
export function getParseLimits(): ParseLimits {
  return {
    maxAnswerChars: getEnvBoundedInt("CV_PIPELINE_MAX_ANSWER_CHARS", 400_000, 1000, 8_000_000),
    maxListItems: getEnvBoundedInt("CV_PIPELINE_MAX_LIST_ITEMS", 1000, 10, 100_000),
    maxFieldChars: getEnvBoundedInt("CV_PIPELINE_MAX_FIELD_CHARS", 6000, 100, 1_000_000),
    maxCitationsPerLine: getEnvBoundedInt("CV_PIPELINE_MAX_CITATIONS_PER_LINE", 40, 1, 1000),
    maxDraftLines: getEnvBoundedInt("CV_PIPELINE_MAX_DRAFT_LINES", 600, 10, 100_000),
    maxDraftCitations: getEnvBoundedInt("CV_PIPELINE_MAX_DRAFT_CITATIONS", 3000, 10, 1_000_000),
  };
}

/** Walks the whole value, read or not, without recursion. */
function assertBounded(root: unknown, limits: ParseLimits): void {
  const longList = `The answer must hold no list or object with more than ${limits.maxListItems} entries`;
  const longText = `The answer must hold no text longer than ${limits.maxFieldChars} characters`;
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string") {
      if (value.length > limits.maxFieldChars) throw new ShapeError(longText);
    } else if (Array.isArray(value)) {
      if (value.length > limits.maxListItems) throw new ShapeError(longList);
      for (const entry of value) pending.push(entry);
    } else if (value !== null && typeof value === "object") {
      const members = Object.entries(value);
      if (members.length > limits.maxListItems) throw new ShapeError(longList);
      for (const [name, member] of members) {
        if (name.length > limits.maxFieldChars) throw new ShapeError(longText);
        pending.push(member);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Reading JSON
// ---------------------------------------------------------------------------

/** The whole answer when it is JSON already (a bare list included), else the object found inside it. */
function readJson(answer: string): unknown {
  try {
    return JSON.parse(answer);
  } catch {
    return extractStructuredJson(answer);
  }
}

/** The text inside one Markdown code fence that wraps the whole answer, else the answer. */
function unfence(answer: string): string {
  const trimmed = answer.trim();
  const mark = "```";
  if (trimmed.length < mark.length * 2 || !trimmed.startsWith(mark) || !trimmed.endsWith(mark)) return trimmed;
  const inner = trimmed.slice(mark.length, -mark.length);
  const firstBreak = inner.indexOf("\n");
  if (firstBreak < 0 || !/^[A-Za-z]*$/.test(inner.slice(0, firstBreak).trim())) return trimmed;
  return inner.slice(firstBreak + 1);
}

/**
 * True when some object in `json` names a member twice. `JSON.parse` keeps the
 * last of two such members and says nothing, so `"supported": false` followed
 * by `"supported": true` would read as true. `json` must already have passed
 * `JSON.parse`; this only walks its tokens.
 */
export function hasRepeatedMember(json: string): boolean {
  /** One entry per open object (the names seen so far) or list (null). */
  const open: (Set<string> | null)[] = [];
  let nameNext = false;
  for (let i = 0; i < json.length; i += 1) {
    const char = json[i];
    if (char === '"') {
      const start = i;
      i += 1;
      while (json[i] !== '"') i += json[i] === "\\" ? 2 : 1;
      const names = open[open.length - 1];
      if (nameNext && names) {
        const name: unknown = JSON.parse(json.slice(start, i + 1));
        if (typeof name !== "string" || names.has(name)) return true;
        names.add(name);
        nameNext = false;
      }
    } else if (char === "{") {
      open.push(new Set());
      nameNext = true;
    } else if (char === "[") {
      open.push(null);
      nameNext = false;
    } else if (char === "}" || char === "]") {
      open.pop();
      nameNext = false;
    } else if (char === ",") {
      nameNext = open[open.length - 1] !== null && open.length > 0;
    }
  }
  return false;
}

/**
 * For the steps whose answer decides whether a draft is released. The answer
 * must be exactly one JSON value, in at most one code fence, with nothing
 * before or after it and no member named twice.
 */
function readOneJson(answer: string): unknown {
  const body = unfence(answer);
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new ShapeError("The answer must be one JSON value with nothing before or after it");
  }
  if (hasRepeatedMember(body)) throw new ShapeError("The answer must not name a member twice in one object");
  return value;
}

function run<T>(answer: string, limits: ParseLimits, read: (value: unknown) => T, exact = false): ParseResult<T> {
  if (answer.length > limits.maxAnswerChars) {
    return { ok: false, error: `The answer is too long: at most ${limits.maxAnswerChars} characters` };
  }
  let value: unknown;
  try {
    value = exact ? readOneJson(answer) : readJson(answer);
  } catch (cause) {
    return { ok: false, error: cause instanceof ShapeError ? cause.message : "The answer is not valid JSON" };
  }
  try {
    assertBounded(value, limits);
    return { ok: true, data: read(value) };
  } catch (cause) {
    if (cause instanceof ShapeError) return { ok: false, error: cause.message };
    throw cause;
  }
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

/** What a plan may refer to. Ids only: safe to build from a pack and log. */
export interface PlanContext {
  roleKindIds: string[];
  factIds: ReadonlySet<string>;
  roles: { id: string; subroleIds: string[] }[];
  sideProjectIds: string[];
  /**
   * For each fact that belongs to a project inside a role, the id of that
   * project's heading fact. The heading is shown with any fact of its project.
   */
  projectHeadings: ReadonlyMap<string, string>;
  /** Examples on offer to the writer (withheld ones removed). */
  exampleNames: string[];
  /** Most facts the writer may be given. */
  maxFacts: number;
  /** Set when the caller fixed the role kind. */
  forcedRoleKind?: string;
}

const TREATMENTS: readonly RoleTreatment[] = ["full", "condensed", "line", "omit"];

function isTreatment(value: unknown): value is RoleTreatment {
  return TREATMENTS.some((treatment) => treatment === value);
}

function readPlan(value: unknown, ctx: PlanContext): Plan {
  const fields = object(value, "The plan");
  const known = (ids: string[]): string[] => ids.filter((id) => ctx.factIds.has(id));

  const roleKind = ctx.forcedRoleKind ?? looseText(fields.get("roleKind"));
  if (!ctx.roleKindIds.includes(roleKind) && ctx.forcedRoleKind === undefined) {
    fail("roleKind", `one of: ${ctx.roleKindIds.join(", ")}`);
  }

  const needs: PlanNeed[] = list(fields.get("needs"), "needs").map((entry, i) => {
    const need = object(entry, `needs[${i}]`);
    return { need: text(need.get("need"), `needs[${i}].need`), factIds: known(ids(need.get("factIds"), `needs[${i}].factIds`)) };
  });
  if (needs.length === 0) fail("needs", "a list with at least one need");

  const roles: Plan["roles"] = [];
  list(fields.get("roles"), "roles").forEach((entry, i) => {
    const role = object(entry, `roles[${i}]`);
    const roleId = id(role.get("roleId"), `roles[${i}].roleId`);
    const source = ctx.roles.find((candidate) => candidate.id === roleId);
    const treatment = role.get("treatment");
    if (!isTreatment(treatment)) return fail(`roles[${i}].treatment`, `one of: ${TREATMENTS.join(", ")}`);
    const subroleIds = ids(role.get("subroleIds"), `roles[${i}].subroleIds`).filter((subroleId) => source?.subroleIds.includes(subroleId));
    if (!source || roles.some((seen) => seen.roleId === roleId)) return;
    const reason = looseText(role.get("reason"));
    roles.push({
      roleId,
      treatment,
      ...(subroleIds.length ? { subroleIds } : {}),
      ...(role.get("additional") === true ? { additional: true } : {}),
      ...(reason ? { reason } : {}),
    });
  });
  if (!roles.some((role) => role.treatment !== "omit")) fail("roles", "a list that keeps at least one known role");
  for (const source of ctx.roles) {
    if (!roles.some((role) => role.roleId === source.id)) roles.push({ roleId: source.id, treatment: "omit" });
  }

  // Evidence named under a need is usable and is taken first when the list is cut. A fact of a
  // project brings the project's heading fact with it, because the heading is shown beside it;
  // a fact that no longer fits together with its heading is left out.
  const evidence = needs.flatMap((need) => need.factIds);
  const listed = known(ids(fields.get("factIds"), "factIds"));
  if (listed.length === 0) fail("factIds", "a list with at least one known fact id");
  const cap = Math.max(1, ctx.maxFacts);
  const retained = new Set<string>();
  for (const factId of [...evidence, ...listed]) {
    const heading = ctx.projectHeadings.get(factId);
    const wanted = [...(heading === undefined ? [] : [heading]), factId].filter((wantedId) => !retained.has(wantedId));
    if (retained.size + wanted.length > cap) continue;
    for (const wantedId of wanted) retained.add(wantedId);
  }
  const factIds = [...retained];
  if (factIds.length === 0) fail("factIds", "a list with at least one known fact id that fits the limit");
  // A need never advertises evidence the writer was not given.
  for (const need of needs) need.factIds = need.factIds.filter((factId) => retained.has(factId));

  const jdAsksForAiCoding = fields.get("jdAsksForAiCoding");
  if (typeof jdAsksForAiCoding !== "boolean") fail("jdAsksForAiCoding", "true or false");

  const example = fieldsOf(fields.get("example"));
  const exampleName = looseText(example?.get("name"));
  const offered = ctx.exampleNames.includes(exampleName);

  return {
    roleKind,
    company: looseText(fields.get("company")),
    jobTitle: looseText(fields.get("jobTitle")),
    headline: text(fields.get("headline"), "headline"),
    needs,
    leadWith: looseText(fields.get("leadWith")),
    roles,
    sideProjectIds: ids(fields.get("sideProjectIds"), "sideProjectIds").filter((projectId) => ctx.sideProjectIds.includes(projectId)),
    factIds,
    leaveOut: strings(fields.get("leaveOut"), "leaveOut"),
    gaps: strings(fields.get("gaps"), "gaps"),
    jdAsksForAiCoding: jdAsksForAiCoding === true,
    example: offered ? { name: exampleName, close: example?.get("close") === true } : { name: null, close: false },
    letterAngle: looseText(fields.get("letterAngle")),
  };
}

export function parsePlan(answer: string, ctx: PlanContext, limits: ParseLimits = getParseLimits()): ParseResult<Plan> {
  return run(answer, limits, (value) => readPlan(value, ctx));
}

// ---------------------------------------------------------------------------
// Draft
// ---------------------------------------------------------------------------

const MIN_PRIORITY = 1;
/** The writer is told this priority means "must stay": the layout step never cuts such a bullet. */
export const MAX_PRIORITY = 5;

/**
 * What one draft may hold, counted as it is read. Each list is bounded by
 * itself, but many lists can each be long, so the check's work depends on the
 * totals: every line read, in whatever list, counts here, and a draft over a
 * total is refused before the check sees it.
 */
interface DraftBudget {
  readonly limits: ParseLimits;
  lines: number;
  citations: number;
}

/** Counts `lines` more lines (or skill items) and the `citations` facts they cite. */
function count(budget: DraftBudget, lines: number, citations: number): void {
  const { maxDraftLines, maxDraftCitations } = budget.limits;
  budget.lines += lines;
  budget.citations += citations;
  if (budget.lines > maxDraftLines) throw new ShapeError(`The draft must hold at most ${maxDraftLines} lines and skill items in all`);
  if (budget.citations > maxDraftCitations) throw new ShapeError(`The lines of the draft must cite at most ${maxDraftCitations} facts in all`);
}

/** `keepsBreaks`: the line is returned as written, line breaks included (the reply), so only its ends are trimmed. */
function line(value: unknown, where: string, budget: DraftBudget, keepsBreaks = false): DraftLine {
  const fields = object(value, where);
  const factIds = ids(fields.get("factIds"), where);
  const maxCitations = budget.limits.maxCitationsPerLine;
  if (factIds.length > maxCitations) fail(where, `a line citing at most ${maxCitations} facts`);
  count(budget, 1, factIds.length);
  const raw = fields.get("priority");
  const priority =
    typeof raw === "number" && Number.isFinite(raw)
      ? Math.min(MAX_PRIORITY, Math.max(MIN_PRIORITY, Math.round(raw)))
      : undefined;
  return {
    text: keepsBreaks ? text(fields.get("text"), where) : oneLine(fields.get("text"), where),
    factIds,
    ...(priority === undefined ? {} : { priority }),
  };
}

/** An optional line: absent, null or empty text all mean "not written". */
function optionalLine(value: unknown, where: string, budget: DraftBudget): DraftLine | undefined {
  if (value === undefined || value === null) return undefined;
  const fields = object(value, where);
  return looseText(fields.get("text")) === "" ? undefined : line(value, where, budget);
}

function lines(value: unknown, where: string, budget: DraftBudget): DraftLine[] {
  return optionalList(value, where).map((entry, i) => line(entry, `${where}[${i}]`, budget));
}

function readProject(value: unknown, where: string, budget: DraftBudget): DraftProject {
  const fields = object(value, where);
  const tech = optionalLine(fields.get("tech"), `${where}.tech`, budget);
  return {
    subroleId: id(fields.get("subroleId"), `${where}.subroleId`),
    heading: line(fields.get("heading"), `${where}.heading`, budget),
    ...(tech ? { tech } : {}),
    bullets: lines(fields.get("bullets"), `${where}.bullets`, budget),
  };
}

function readRole(value: unknown, where: string, budget: DraftBudget): DraftRole {
  const fields = object(value, where);
  const blurb = optionalLine(fields.get("blurb"), `${where}.blurb`, budget);
  const bullets = lines(fields.get("bullets"), `${where}.bullets`, budget);
  const projects = optionalList(fields.get("projects"), `${where}.projects`).map((entry, i) => readProject(entry, `${where}.projects[${i}]`, budget));
  return {
    roleId: id(fields.get("roleId"), `${where}.roleId`),
    ...(blurb ? { blurb } : {}),
    ...(projects.length ? { projects } : {}),
    ...(bullets.length ? { bullets } : {}),
  };
}

function readCv(value: unknown, budget: DraftBudget): DraftCv {
  const fields = object(value, "cv");
  const roles = list(fields.get("roles"), "cv.roles").map((entry, i) => readRole(entry, `cv.roles[${i}]`, budget));
  if (roles.length === 0) fail("cv.roles", "a list with at least one role");

  const sideProjects: DraftSideProject[] = optionalList(fields.get("sideProjects"), "cv.sideProjects").map((entry, i) => {
    const project = object(entry, `cv.sideProjects[${i}]`);
    return {
      projectId: id(project.get("projectId"), `cv.sideProjects[${i}].projectId`),
      bullets: lines(project.get("bullets"), `cv.sideProjects[${i}].bullets`, budget),
    };
  });

  const skills: DraftSkillGroup[] = optionalList(fields.get("skills"), "cv.skills")
    .map((entry, i) => {
      const group = object(entry, `cv.skills[${i}]`);
      const items = [...new Set(strings(group.get("items"), `cv.skills[${i}]`).map(foldWhiteSpace))];
      count(budget, items.length, 0);
      return { category: oneLine(group.get("category"), `cv.skills[${i}]`), items };
    })
    .filter((group) => group.items.length > 0);

  return {
    headline: oneLine(fields.get("headline"), "cv.headline"),
    summary: line(fields.get("summary"), "cv.summary", budget),
    roles,
    sideProjects,
    skills,
    educationIds: ids(fields.get("educationIds"), "cv.educationIds"),
    certificationIds: ids(fields.get("certificationIds"), "cv.certificationIds"),
  };
}

function readLetter(value: unknown, budget: DraftBudget): DraftLetter {
  const fields = object(value, "letter");
  const paragraphs = lines(fields.get("paragraphs"), "letter.paragraphs", budget);
  if (paragraphs.length === 0) fail("letter.paragraphs", "a list with at least one paragraph");
  return {
    greeting: oneLine(fields.get("greeting"), "letter.greeting"),
    paragraphs,
    closing: oneLine(fields.get("closing"), "letter.closing"),
  };
}

/** The label of the reply, the one line that is returned with its line breaks. */
const REPLY_WHERE = "reply";

export interface DraftWants {
  wantLetter: boolean;
  wantReply: boolean;
}

export function parseDraft(answer: string, wants: DraftWants, limits: ParseLimits = getParseLimits()): ParseResult<Draft> {
  return run(answer, limits, (value) => {
    const budget: DraftBudget = { limits, lines: 0, citations: 0 };
    const fields = object(value, "The draft");
    if (fields.get("cv") === undefined) fail("cv", "present");
    const cv = readCv(fields.get("cv"), budget);
    const draft: Draft = { cv };
    if (wants.wantLetter) {
      if (fields.get("letter") === undefined || fields.get("letter") === null) fail("letter", "present");
      draft.letter = readLetter(fields.get("letter"), budget);
    }
    if (wants.wantReply) {
      if (fields.get("reply") === undefined || fields.get("reply") === null) fail("reply", "present");
      draft.reply = line(fields.get("reply"), REPLY_WHERE, budget, true);
    }
    return draft;
  });
}

// ---------------------------------------------------------------------------
// Review
// ---------------------------------------------------------------------------

/**
 * Fewest letters and digits a reviewer's quote must hold to be followed. A
 * shorter one ("to", "40") is in almost any line, so it could neither place a
 * problem nor show that a revision dealt with it.
 */
const MIN_QUOTE_CHARS = 3;

/**
 * The letters and digits of `text`, lower-cased, in the one spelling the code
 * check reads (NFKC, no trademark signs or characters that print nothing). Two
 * texts with the same result differ only in punctuation, spacing, letter case
 * or letter form: the words are the same.
 */
export function wordChars(text: string): string {
  return normaliseText(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * Every place `wanted` occurs in the lines laid end to end (so across adjacent
 * lines too): for each line it runs through, that line's index and the part
 * of `wanted` inside the line.
 */
function occurrences(wanted: string, lines: readonly string[]): { line: number; piece: string }[][] {
  const starts: number[] = [];
  let all = "";
  for (const text of lines) {
    starts.push(all.length);
    all += wordChars(text);
  }
  const found: { line: number; piece: string }[][] = [];
  let line = 0;
  for (let at = all.indexOf(wanted); at >= 0; at = all.indexOf(wanted, at + 1)) {
    const end = at + wanted.length;
    // Occurrences come in order, so the line an occurrence starts in never moves back.
    while (line + 1 < starts.length && starts[line + 1] <= at) line += 1;
    const parts: { line: number; piece: string }[] = [];
    for (let i = line; i < starts.length && starts[i] < end; i += 1) {
      const piece = all.slice(Math.max(at, starts[i]), Math.min(end, starts[i + 1] ?? all.length));
      if (piece !== "") parts.push({ line: i, piece });
    }
    found.push(parts);
  }
  return found;
}

/**
 * What code can follow of a reviewer's quote through a revision: for each
 * line of `reviewed` (the draft the reviewer read, in printed order) that the
 * quote runs through, the quoted letters and digits inside that line. A quote
 * may run over adjacent lines; each line's piece is then followed on its own,
 * so moving or cutting one of the lines does not hide the other's words.
 *
 * Only letters and digits count, lower-cased and NFKC-normalised: a revision
 * that changes punctuation, spacing or case has not changed the words.
 *
 * Empty when the quote cannot be followed: it holds fewer than three letters
 * or digits, or its words are not in the draft. A piece shorter than that is
 * dropped when a longer one is there; when every piece is shorter, the whole
 * quote is the one piece.
 */
export function followableQuote(quote: string, reviewed: readonly string[]): string[] {
  const wanted = wordChars(quote);
  if ([...wanted].length < MIN_QUOTE_CHARS) return [];
  const pieces = occurrences(wanted, reviewed).flat().map((part) => part.piece);
  if (pieces.length === 0) return [];
  const long = pieces.filter((piece) => [...piece].length >= MIN_QUOTE_CHARS);
  return [...new Set(long.length > 0 ? long : [wanted])];
}

/**
 * The indexes, in order, of the `lines` that still hold one of `pieces` (from
 * `followableQuote`): in one line, or run over adjacent lines. Compared as
 * letters and digits only, so only a change of words removes a line from it.
 */
export function linesHolding(pieces: readonly string[], lines: readonly string[]): number[] {
  const holding = new Set<number>();
  for (const piece of pieces) {
    for (const parts of occurrences(piece, lines)) {
      for (const part of parts) holding.add(part.line);
    }
  }
  return [...holding].sort((a, b) => a - b);
}

export interface ReviewRules {
  /** Most problems kept. Blocking problems are all kept, whatever this says. */
  max: number;
  /** Kinds that block `ready` until the quoted words have changed or are gone from the draft. */
  blockingKinds: readonly ReviewProblemKind[];
  /** The text of each line of the draft the reviewer read. */
  draftLines: readonly string[];
  /** The location labels of those lines. */
  labels: ReadonlySet<string>;
}

/** Where a reviewer problem is reported when the reviewer named no line of the draft. */
export const REVIEW_WHERE = "review";

/**
 * An empty problems list is a clean review. Anything else must be usable in
 * full: every entry an object that names a problem and a known kind, and for
 * a blocking kind a quote code can follow (`followableQuote`), because that
 * quote is how code later tells whether the problem was dealt with. One bad
 * entry refuses the
 * whole answer, so a broken review is retried and never read as a clean one.
 * `where` is kept only when it is one of the draft's labels: a location is
 * logged, so it is never text the reviewer wrote.
 */
export function parseReview(answer: string, rules: ReviewRules, limits: ParseLimits = getParseLimits()): ParseResult<ReviewProblem[]> {
  return run(
    answer,
    limits,
    (value) => {
      const entries = Array.isArray(value) ? value : list(object(value, "The review").get("problems"), "problems");
      const problems = entries.map((entry, i): ReviewProblem => {
        const at = `problems[${i}]`;
        const fields = object(entry, at);
        const named = looseText(fields.get("kind")).toLowerCase();
        const kind = REVIEW_PROBLEM_KINDS.find((candidate) => candidate === named) ?? fail(`${at}.kind`, `one of: ${REVIEW_PROBLEM_KINDS.join(", ")}`);
        const quote = looseText(fields.get("quote"));
        if (rules.blockingKinds.includes(kind) && followableQuote(quote, rules.draftLines).length === 0) {
          fail(`${at}.quote`, "the exact words at fault, copied from the draft, with at least three letters or digits");
        }
        const fix = looseText(fields.get("fix"));
        const where = looseText(fields.get("where"));
        return {
          where: rules.labels.has(where) ? where : REVIEW_WHERE,
          kind,
          quote,
          problem: text(fields.get("problem"), `${at}.problem`),
          ...(fix ? { fix } : {}),
        };
      });
      // The limit never cuts a blocking problem: those come first, and the others fill what is left of it.
      const isBlocking = (problem: ReviewProblem) => rules.blockingKinds.includes(problem.kind);
      const blocking = problems.filter(isBlocking);
      return [...blocking, ...problems.filter((problem) => !isBlocking(problem)).slice(0, Math.max(0, rules.max - blocking.length))];
    },
    true
  );
}

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

/**
 * The lines judged unsupported. `labels` are the lines the verifier was asked
 * about: an answer that leaves one out, or gives it anything but `true` or
 * `false`, is refused, so a skipped line is never taken as supported. When a
 * line has two verdicts, one `false` is enough. Labels not asked about are
 * ignored. The answer must be one JSON value with no member named twice, so
 * a second `supported` cannot overwrite the first.
 */
export function parseVerify(answer: string, labels: readonly string[], limits: ParseLimits = getParseLimits()): ParseResult<UnsupportedLine[]> {
  return run(answer, limits, (value) => {
    const entries = Array.isArray(value) ? value : list(object(value, "The verification").get("lines"), "lines");
    const asked = new Set(labels);
    const seen = new Set<string>();
    const unsupported = new Map<string, UnsupportedLine>();
    for (const entry of entries) {
      const fields = object(entry, "lines[]");
      const where = looseText(fields.get("where"));
      if (!asked.has(where)) continue;
      const supported = fields.get("supported");
      if (typeof supported !== "boolean") fail("lines[].supported", "true or false");
      seen.add(where);
      if (!supported && !unsupported.has(where)) {
        unsupported.set(where, { where, quote: looseText(fields.get("quote")), reason: looseText(fields.get("reason")) });
      }
    }
    if (labels.some((label) => !seen.has(label))) fail("lines", "a verdict for every line");
    return [...new Set(labels)].flatMap((label) => unsupported.get(label) ?? []);
  }, true);
}

// ---------------------------------------------------------------------------
// Repair
// ---------------------------------------------------------------------------

/**
 * The lines the repair step rewrote. `labels` are the lines it was asked
 * about: it may leave any of them out (that line then stays as it is), but an
 * answer that names another label, or one label twice, is refused, so the
 * step can rewrite nothing it was not shown and which text is used never
 * depends on order. Each replacement is read as a draft line is, under the
 * same limits and with its white space folded the same way. The answer must
 * be one JSON value with no member named twice.
 */
export function parseRepair(answer: string, labels: readonly string[], limits: ParseLimits = getParseLimits()): ParseResult<LineReplacement[]> {
  return run(answer, limits, (value) => {
    const budget: DraftBudget = { limits, lines: 0, citations: 0 };
    const asked = new Set(labels);
    const seen = new Set<string>();
    return list(object(value, "The repair").get("lines"), "lines").map((entry, i): LineReplacement => {
      const at = `lines[${i}]`;
      const where = looseText(object(entry, at).get("where"));
      if (!asked.has(where)) fail(`${at}.where`, "the label of a line that was listed");
      if (seen.has(where)) fail(`${at}.where`, "a label given only once");
      seen.add(where);
      const { text: replaced, factIds } = line(entry, at, budget, where === REPLY_WHERE);
      return { where, text: replaced, factIds };
    });
  }, true);
}
