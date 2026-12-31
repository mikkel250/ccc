/**
 * Turns a model's text answer into a validated `Plan`, `Draft` or list of
 * `ReviewProblem`. Model output is external data: nothing reaches the rest of
 * the pipeline without passing through here.
 *
 * Error text names the field or location at fault and never quotes the
 * answer, so it is safe to log.
 */
import { extractStructuredJson } from "../eval-parse";
import type {
  Draft,
  DraftCv,
  DraftLetter,
  DraftLine,
  DraftProject,
  DraftRole,
  DraftSideProject,
  DraftSkillGroup,
  Plan,
  PlanNeed,
  ReviewProblem,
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

function looseText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Strings only, trimmed, empties and repeats removed. */
function strings(value: unknown, where: string): string[] {
  const out: string[] = [];
  for (const entry of optionalList(value, where)) {
    if (typeof entry !== "string") return fail(where, "a list of text");
    const trimmed = entry.trim();
    if (trimmed !== "" && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

/** The whole answer when it is JSON already (a bare list included), else the object found inside it. */
function readJson(answer: string): unknown {
  try {
    return JSON.parse(answer);
  } catch {
    return extractStructuredJson(answer);
  }
}

function run<T>(answer: string, read: (value: unknown) => T): ParseResult<T> {
  let value: unknown;
  try {
    value = readJson(answer);
  } catch {
    return { ok: false, error: "The answer is not valid JSON" };
  }
  try {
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
    return { need: text(need.get("need"), `needs[${i}].need`), factIds: known(strings(need.get("factIds"), `needs[${i}].factIds`)) };
  });
  if (needs.length === 0) fail("needs", "a list with at least one need");

  const roles: Plan["roles"] = [];
  list(fields.get("roles"), "roles").forEach((entry, i) => {
    const role = object(entry, `roles[${i}]`);
    const roleId = looseText(role.get("roleId"));
    const source = ctx.roles.find((candidate) => candidate.id === roleId);
    const treatment = role.get("treatment");
    if (!isTreatment(treatment)) return fail(`roles[${i}].treatment`, `one of: ${TREATMENTS.join(", ")}`);
    if (!source || roles.some((seen) => seen.roleId === roleId)) return;
    const subroleIds = strings(role.get("subroleIds"), `roles[${i}].subroleIds`).filter((id) => source.subroleIds.includes(id));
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

  // Evidence named under a need is always usable, and survives the cut.
  const evidence = needs.flatMap((need) => need.factIds);
  const listed = known(strings(fields.get("factIds"), "factIds"));
  const factIds = [...new Set([...evidence, ...listed])].slice(0, Math.max(1, ctx.maxFacts));
  if (listed.length === 0) fail("factIds", "a list with at least one known fact id");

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
    sideProjectIds: strings(fields.get("sideProjectIds"), "sideProjectIds").filter((id) => ctx.sideProjectIds.includes(id)),
    factIds,
    leaveOut: strings(fields.get("leaveOut"), "leaveOut"),
    gaps: strings(fields.get("gaps"), "gaps"),
    jdAsksForAiCoding: jdAsksForAiCoding === true,
    example: offered ? { name: exampleName, close: example?.get("close") === true } : { name: null, close: false },
    letterAngle: looseText(fields.get("letterAngle")),
  };
}

export function parsePlan(answer: string, ctx: PlanContext): ParseResult<Plan> {
  return run(answer, (value) => readPlan(value, ctx));
}

// ---------------------------------------------------------------------------
// Draft
// ---------------------------------------------------------------------------

const MIN_PRIORITY = 1;
const MAX_PRIORITY = 5;

function line(value: unknown, where: string): DraftLine {
  const fields = object(value, where);
  const raw = fields.get("priority");
  const priority =
    typeof raw === "number" && Number.isFinite(raw)
      ? Math.min(MAX_PRIORITY, Math.max(MIN_PRIORITY, Math.round(raw)))
      : undefined;
  return {
    text: text(fields.get("text"), where),
    factIds: strings(fields.get("factIds"), where),
    ...(priority === undefined ? {} : { priority }),
  };
}

/** An optional line: absent, null or empty text all mean "not written". */
function optionalLine(value: unknown, where: string): DraftLine | undefined {
  if (value === undefined || value === null) return undefined;
  const fields = object(value, where);
  return looseText(fields.get("text")) === "" ? undefined : line(value, where);
}

function lines(value: unknown, where: string): DraftLine[] {
  return optionalList(value, where).map((entry, i) => line(entry, `${where}[${i}]`));
}

function readProject(value: unknown, where: string): DraftProject {
  const fields = object(value, where);
  const tech = optionalLine(fields.get("tech"), `${where}.tech`);
  return {
    subroleId: text(fields.get("subroleId"), `${where}.subroleId`),
    heading: line(fields.get("heading"), `${where}.heading`),
    ...(tech ? { tech } : {}),
    bullets: lines(fields.get("bullets"), `${where}.bullets`),
  };
}

function readRole(value: unknown, where: string): DraftRole {
  const fields = object(value, where);
  const blurb = optionalLine(fields.get("blurb"), `${where}.blurb`);
  const bullets = lines(fields.get("bullets"), `${where}.bullets`);
  const projects = optionalList(fields.get("projects"), `${where}.projects`).map((entry, i) => readProject(entry, `${where}.projects[${i}]`));
  return {
    roleId: text(fields.get("roleId"), `${where}.roleId`),
    ...(blurb ? { blurb } : {}),
    ...(projects.length ? { projects } : {}),
    ...(bullets.length ? { bullets } : {}),
  };
}

function readCv(value: unknown): DraftCv {
  const fields = object(value, "cv");
  const roles = list(fields.get("roles"), "cv.roles").map((entry, i) => readRole(entry, `cv.roles[${i}]`));
  if (roles.length === 0) fail("cv.roles", "a list with at least one role");

  const sideProjects: DraftSideProject[] = optionalList(fields.get("sideProjects"), "cv.sideProjects").map((entry, i) => {
    const project = object(entry, `cv.sideProjects[${i}]`);
    return {
      projectId: text(project.get("projectId"), `cv.sideProjects[${i}].projectId`),
      bullets: lines(project.get("bullets"), `cv.sideProjects[${i}].bullets`),
    };
  });

  const skills: DraftSkillGroup[] = optionalList(fields.get("skills"), "cv.skills")
    .map((entry, i) => {
      const group = object(entry, `cv.skills[${i}]`);
      return { category: text(group.get("category"), `cv.skills[${i}]`), items: strings(group.get("items"), `cv.skills[${i}]`) };
    })
    .filter((group) => group.items.length > 0);

  return {
    headline: text(fields.get("headline"), "cv.headline"),
    summary: line(fields.get("summary"), "cv.summary"),
    roles,
    sideProjects,
    skills,
    educationIds: strings(fields.get("educationIds"), "cv.educationIds"),
    certificationIds: strings(fields.get("certificationIds"), "cv.certificationIds"),
  };
}

function readLetter(value: unknown): DraftLetter {
  const fields = object(value, "letter");
  const paragraphs = lines(fields.get("paragraphs"), "letter.paragraphs");
  if (paragraphs.length === 0) fail("letter.paragraphs", "a list with at least one paragraph");
  return {
    greeting: text(fields.get("greeting"), "letter.greeting"),
    paragraphs,
    closing: text(fields.get("closing"), "letter.closing"),
  };
}

export interface DraftWants {
  wantLetter: boolean;
  wantReply: boolean;
}

export function parseDraft(answer: string, wants: DraftWants): ParseResult<Draft> {
  return run(answer, (value) => {
    const fields = object(value, "The draft");
    if (fields.get("cv") === undefined) fail("cv", "present");
    const cv = readCv(fields.get("cv"));
    const draft: Draft = { cv };
    if (wants.wantLetter) {
      if (fields.get("letter") === undefined || fields.get("letter") === null) fail("letter", "present");
      draft.letter = readLetter(fields.get("letter"));
    }
    if (wants.wantReply) {
      if (fields.get("reply") === undefined || fields.get("reply") === null) fail("reply", "present");
      draft.reply = line(fields.get("reply"), "reply");
    }
    return draft;
  });
}

// ---------------------------------------------------------------------------
// Review
// ---------------------------------------------------------------------------

const PROBLEM_KINDS: readonly ReviewProblem["kind"][] = ["overclaim", "generic", "weak_top", "mismatch", "avoid_list", "voice", "other"];

function problemKind(value: unknown): ReviewProblem["kind"] {
  return PROBLEM_KINDS.find((kind) => kind === value) ?? "other";
}

/**
 * Entries that name no problem are dropped; an answer with no problems list
 * at all is refused, so a reviewer that answered with something else (a
 * score, praise) is not mistaken for a clean review.
 */
export function parseReview(answer: string, max: number): ParseResult<ReviewProblem[]> {
  return run(answer, (value) => {
    const entries = Array.isArray(value) ? value : list(object(value, "The review").get("problems"), "problems");
    const problems: ReviewProblem[] = [];
    for (const entry of entries) {
      const fields = fieldsOf(entry);
      const problem = looseText(fields?.get("problem"));
      if (!fields || problem === "") continue;
      const fix = looseText(fields.get("fix"));
      problems.push({
        where: looseText(fields.get("where")),
        kind: problemKind(fields.get("kind")),
        quote: looseText(fields.get("quote")),
        problem,
        ...(fix ? { fix } : {}),
      });
    }
    return problems.slice(0, Math.max(0, max));
  });
}

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

/**
 * The lines judged unsupported. `labels` are the lines the verifier was asked
 * about: an answer that leaves one out, or gives it anything but `true` or
 * `false`, is refused, so a skipped line is never taken as supported. When a
 * line has two verdicts, one `false` is enough. Labels not asked about are
 * ignored.
 */
export function parseVerify(answer: string, labels: readonly string[]): ParseResult<UnsupportedLine[]> {
  return run(answer, (value) => {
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
  });
}
