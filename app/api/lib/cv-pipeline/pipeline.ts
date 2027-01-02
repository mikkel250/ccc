/**
 * The CV pipeline: plan, write, check in code, review in a fresh context,
 * revise once, check again, render and fit the layout, then verify each
 * line of the final text against the facts it cites. Lines still at fault
 * are then rewritten once, each on its own, and verified again (`repair.ts`).
 *
 * Nothing is passed quietly. A draft with any error left is returned marked
 * `needs_review` with the reasons; a run that never produced a draft fails.
 *
 * Privacy: prompts, drafts, issue messages and reviewer notes are private.
 * This module logs nothing; errors it returns hold fixed text only.
 */
import {
  getEnvBoolean,
  getEnvBoundedInt,
  getEnvFloat,
  getEnvNumber,
  getEnvString,
  getTailorModel,
  REASONING_EFFORTS,
  type ReasoningEffort,
} from "../../../../lib/env";
import { parseNamespacedProvider } from "../../../../lib/providers";
import { assembleDocuments, printedDraft } from "./assemble";
import type { SkillEvidence } from "./check";
import { closeLetterForms, getLetterForms, type LetterForms } from "./letter-forms";
import { countWords, toPrintableText } from "./printable";
import { followableQuote, getParseLimits, linesHolding, MAX_PRIORITY, parseDraft, parsePlan, parseReview, parseVerify, REVIEW_WHERE, type ParseResult, type PlanContext } from "./parse";
import {
  buildPlanPrompt,
  buildReviewPrompt,
  buildRevisePrompt,
  buildVerifyPrompt,
  buildWritePrompt,
  getMaxPlanFacts,
  getMaxReviewProblems,
  listClaimLines,
  listDraftLines,
  type DraftLineView,
  type StepPrompt,
} from "./prompts";
import { getRepairSettings, recordVerdicts, repairOnce, verdictIssues, type RepairSettings, type Verdicts } from "./repair";
import { getAttemptsPerModel, type StepFailureReason, type StepRequest, type StepResult } from "./step-runner";
import {
  REVIEW_PROBLEM_KINDS,
  type ReviewProblemKind,
} from "./types";
import type {
  CvPipelineFailure,
  CvPipelineInput,
  CvPipelineResult,
  CvSectionId,
  Draft,
  DraftLine,
  Issue,
  Pack,
  PdfInspection,
  PipelineStepName,
  Plan,
  RenderedDocument,
  ReviewProblem,
  RoleKind,
  StepTelemetry,
} from "./types";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export type ModelStep = "plan" | "write" | "review" | "revise" | "verify" | "repair";

export interface StepSettings {
  /** Namespaced model strings, tried in order. */
  models: string[];
  effort?: ReasoningEffort;
  maxTokens: number;
  temperature: number;
}

export interface PipelineConfig {
  steps: Record<ModelStep, StepSettings>;
  /** The line-level repair after the verify step. */
  repair: RepairSettings;
  /** A CV whose printed lines hold fewer words than this share of its role kind's target, in percent, is reported as short. 0: never. */
  minCvWordsPercent: number;
  /**
   * Words the planner is asked to plan in facts for experience, as a share of
   * the role kind's target CV words, in percent. 0: it is given no number.
   */
  minPlanWordsPercent: number;
  /** Most rounds of cutting bullets to fit the CV's page limit. */
  maxTrims: number;
  /** Bullets cut per round while the CV is more than a page over. */
  trimBatch: number;
  /** Printed lines one bullet is taken to fill, used to size the cut when the CV is under a page over. */
  trimLinesPerBullet: number;
  /** When true, a layout that could not be checked is an error, not a warning. */
  requireLayout: boolean;
  /** Example shown for craft only when the planner finds none close to the job. Empty: the pack's reference example, if it names one. */
  craftExample: string;
  /** Reviewer problem kinds that block `ready` when their words survive the revision. */
  blockingReviewKinds: ReviewProblemKind[];
  maxLetterPages: number;
  /** The closed forms the letter's greeting and closing are held to. */
  letterForms: LetterForms;
}

/** The repair step has no defaults of its own: what `CV_PIPELINE_REPAIR_*` does not set, it takes from the revise step. */
const STEP_DEFAULTS: Record<Exclude<ModelStep, "repair">, { maxTokens: number; temperature: number }> = {
  plan: { maxTokens: 8000, temperature: 0.2 },
  write: { maxTokens: 16000, temperature: 0.6 },
  review: { maxTokens: 6000, temperature: 0.2 },
  revise: { maxTokens: 16000, temperature: 0.4 },
  verify: { maxTokens: 8000, temperature: 0 },
};

/**
 * The entries of a comma-separated setting, or `undefined` when the variable
 * is absent (the caller then uses its default). A variable that is there but
 * blank, or holds only commas, throws and names the variable: a setting
 * someone wrote down never quietly becomes the default.
 */
function listSetting(key: string): string[] | undefined {
  const raw: string | undefined = process.env[key];
  if (raw === undefined) return undefined;
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (entries.length === 0) throw new Error(`${key} is set but empty: list at least one entry, or remove the variable to use its default`);
  return entries;
}

/**
 * A step's model chain. Absent: `TAILOR_MODEL`. A chain that is set must name
 * only usable `provider/model` strings; blank or mistyped, it never falls
 * back, so the pack is not sent to a model nobody chose.
 */
function modelChain(key: string): string[] {
  const models = listSetting(key);
  if (models === undefined) return [getTailorModel()];
  for (const model of models) {
    try {
      parseNamespacedProvider(model);
    } catch {
      throw new Error(`${key} must list provider/model strings with a known provider`);
    }
  }
  return models;
}

/**
 * A step's settings from `CV_PIPELINE_<STEP>_*`. `defaults` are used where a
 * variable is absent. When they name models or an effort (the settings of
 * another step), those are used too; otherwise the chain is `TAILOR_MODEL`.
 */
function stepSettings(step: ModelStep, defaults: Pick<StepSettings, "maxTokens" | "temperature"> & Partial<StepSettings>): StepSettings {
  const prefix = `CV_PIPELINE_${step.toUpperCase()}`;
  const rawEffort = getEnvString(`${prefix}_EFFORT`)?.trim().toLowerCase();
  const effort = REASONING_EFFORTS.find((candidate) => candidate === rawEffort);
  if (rawEffort && effort === undefined) {
    throw new Error(`${prefix}_EFFORT must be one of: ${REASONING_EFFORTS.join(", ")}`);
  }
  const chosen = effort ?? defaults.effort;
  return {
    models: defaults.models && process.env[`${prefix}_MODELS`] === undefined ? defaults.models : modelChain(`${prefix}_MODELS`),
    ...(chosen ? { effort: chosen } : {}),
    maxTokens: Math.max(1, getEnvNumber(`${prefix}_MAX_TOKENS`, defaults.maxTokens)),
    temperature: getEnvFloat(`${prefix}_TEMPERATURE`, defaults.temperature),
  };
}

const BLOCKING_REVIEW_KINDS_KEY = "CV_PIPELINE_BLOCKING_REVIEW_KINDS";
const DEFAULT_BLOCKING_REVIEW_KINDS: ReviewProblemKind[] = ["overclaim", "avoid_list", "mismatch"];

/** Absent: the default. A misspelt kind would quietly stop blocking, so an unknown kind, or a list that is there but blank, throws. */
function blockingReviewKinds(): ReviewProblemKind[] {
  const entries = listSetting(BLOCKING_REVIEW_KINDS_KEY);
  if (entries === undefined) return DEFAULT_BLOCKING_REVIEW_KINDS;
  const kinds = entries.map((entry) => REVIEW_PROBLEM_KINDS.find((kind) => kind === entry));
  const known = kinds.filter((kind) => kind !== undefined);
  if (known.length !== kinds.length) {
    throw new Error(`${BLOCKING_REVIEW_KINDS_KEY} must list one or more of: ${REVIEW_PROBLEM_KINDS.join(", ")}`);
  }
  return known;
}

const MAX_TRIMS_LIMIT = 50;
const MAX_TRIM_BATCH = 50;
const MAX_TRIM_LINES_PER_BULLET = 10;
const MAX_LETTER_PAGES_LIMIT = 10;
const WHOLE_PERCENT = 100;
/** Source text may be asked for well beyond the words that print. */
const MAX_PLAN_WORDS_PERCENT = 1000;

/**
 * Reads every setting the pipeline uses. Throws on a setting it cannot use,
 * including the counts other modules read per call, so a bad value stops the
 * run before the first model call.
 */
export function getPipelineConfig(): PipelineConfig {
  getMaxPlanFacts();
  getMaxReviewProblems();
  getAttemptsPerModel();
  getParseLimits();
  const revise = stepSettings("revise", STEP_DEFAULTS.revise);
  return {
    steps: {
      plan: stepSettings("plan", STEP_DEFAULTS.plan),
      write: stepSettings("write", STEP_DEFAULTS.write),
      review: stepSettings("review", STEP_DEFAULTS.review),
      revise,
      verify: stepSettings("verify", STEP_DEFAULTS.verify),
      repair: stepSettings("repair", revise),
    },
    repair: getRepairSettings(),
    minCvWordsPercent: getEnvBoundedInt("CV_PIPELINE_MIN_CV_WORDS_PERCENT", 75, 0, WHOLE_PERCENT),
    minPlanWordsPercent: getEnvBoundedInt("CV_PIPELINE_MIN_PLAN_WORDS_PERCENT", 150, 0, MAX_PLAN_WORDS_PERCENT),
    maxTrims: getEnvBoundedInt("CV_PIPELINE_MAX_TRIMS", 8, 0, MAX_TRIMS_LIMIT),
    trimBatch: getEnvBoundedInt("CV_PIPELINE_TRIM_BATCH", 6, 1, MAX_TRIM_BATCH),
    trimLinesPerBullet: getEnvBoundedInt("CV_PIPELINE_TRIM_LINES_PER_BULLET", 2, 1, MAX_TRIM_LINES_PER_BULLET),
    requireLayout: getEnvBoolean("CV_PIPELINE_REQUIRE_LAYOUT", true),
    craftExample: getEnvString("CV_PIPELINE_CRAFT_EXAMPLE", "")!.trim(),
    blockingReviewKinds: blockingReviewKinds(),
    maxLetterPages: getEnvBoundedInt("CV_LETTER_MAX_PAGES", 1, 1, MAX_LETTER_PAGES_LIMIT),
    letterForms: getLetterForms(),
  };
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

export interface BuiltDocuments {
  cvDocx: Buffer;
  letterDocx?: Buffer;
  /** Letter as plain text, paragraphs separated by a blank line. */
  letterText?: string;
  /** Master-schema-shaped CV JSON without fact ids. */
  curatedJson: unknown;
}

export type LayoutResult = { ok: true; pdf: Buffer; inspection: PdfInspection } | { ok: false; error: string };

export interface CvPipelineDeps {
  pack: Pack;
  roleKinds: RoleKind[];
  config: PipelineConfig;
  runStep: <T>(request: StepRequest<T>) => Promise<StepResult<T>>;
  /** The code check. No model involved. */
  check: (draft: Draft, plan: Plan, roleKind: RoleKind, input: CvPipelineInput) => Issue[];
  /** The draft's skills that are not on the master skills list, with the planned facts that mention them. For the review and verify steps. */
  skillEvidence: (draft: Draft, plan: Plan) => SkillEvidence[];
  /** Whether a sound line holds nothing a shorter wording could lose: no number, period, hedge, status, negation or absolute. For the repair step. */
  mayShorten: (text: string) => boolean;
  /** Draft to Word files. Throws when a document cannot be built. */
  build: (draft: Draft, plan: Plan, roleKind: RoleKind) => Promise<BuiltDocuments>;
  /** Word file to PDF, plus what the pages look like. `error` is fixed, safe text. */
  layout: (docx: Buffer) => Promise<LayoutResult>;
  /** A fresh random marker on every call. Called once per prompt, when the text the prompt will fence already exists. */
  nonce: () => string;
  now: () => number;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const DEFAULT_PRIORITY = 3;

function errorCount(issues: Issue[]): number {
  return issues.filter((issue) => issue.severity === "error").length;
}

function failure(step: PipelineStepName, reason: StepFailureReason, steps: StepTelemetry[]): CvPipelineFailure {
  if (reason === "aborted") return { ok: false, error: "The run was cancelled", status: 503, steps };
  if (reason === "bad_output") return { ok: false, error: `The model did not return a usable answer for the ${step} step`, status: 422, steps };
  return { ok: false, error: `No model was available for the ${step} step`, status: 503, steps };
}

/**
 * The reviewer's problems as they stand against the text that prints now.
 * `reviewed` are the lines the reviewer read, `final` the lines that print.
 * A problem is dealt with only when its quoted words changed:
 * - A problem whose quote code can follow (`followableQuote`) is dealt with
 *   once no final line holds those words (revised away, or cut to fit the
 *   page). Punctuation, spacing and letter case are not words: a revision
 *   that changes only those leaves the problem standing. While a line holds
 *   the words, the problem is reported at that line: a label goes stale when
 *   a revision or a cut moves the line.
 * - A problem with no quote, or with one that cannot be followed (too short,
 *   or never in the draft), is never dropped: it stays, tied to no line.
 *   `parseReview` refuses a blocking problem without a followable quote, so
 *   only advisory ones (warnings) can be of this kind.
 */
function unresolvedProblems(problems: ReviewProblem[], reviewed: DraftLineView[], final: DraftLineView[]): ReviewProblem[] {
  const reviewedTexts = reviewed.map((line) => line.text);
  const finalTexts = final.map((line) => line.text);
  return problems.flatMap((problem): ReviewProblem[] => {
    const pieces = followableQuote(problem.quote, reviewedTexts);
    if (pieces.length === 0) return [{ ...problem, where: REVIEW_WHERE }];
    const holding = linesHolding(pieces, finalTexts).map((index) => final[index]);
    if (holding.length === 0) return [];
    if (problem.where === REVIEW_WHERE || holding.some((line) => line.where === problem.where)) return [problem];
    return [{ ...problem, where: holding[0].where }];
  });
}

/** For each fact inside a role's project, the id of that project's heading fact. */
function projectHeadingFacts(pack: Pack): Map<string, string> {
  const headingOf = new Map<string, string>();
  for (const role of pack.roles) {
    for (const subrole of role.subroles) {
      const heading = subrole.factIds.find((factId) => pack.facts[factId]?.kind === "heading");
      if (heading !== undefined) headingOf.set(`project:${subrole.id}`, heading);
    }
  }
  const out = new Map<string, string>();
  for (const fact of Object.values(pack.facts)) {
    const heading = headingOf.get(fact.scope);
    if (heading !== undefined && heading !== fact.id) out.set(fact.id, heading);
  }
  return out;
}

/**
 * A warning when the CV's printed lines hold fewer words than `minPercent` of
 * the role kind's target. It is sent to the one revision, which may add
 * planned facts. Never an error: a short CV alone is no reason for review.
 */
function underTarget(printedLines: DraftLineView[], roleKind: RoleKind, minPercent: number): Issue[] {
  const words = printedLines
    .filter((line) => line.where.startsWith("cv."))
    .reduce((sum, line) => sum + countWords(line.text), 0);
  if (words * WHOLE_PERCENT >= roleKind.targetCvWords * minPercent) return [];
  return [
    {
      code: "cv_under_target",
      severity: "warn",
      where: "cv",
      message: `The CV has about ${words} words; the target for this kind of role is about ${roleKind.targetCvWords}. If planned facts that would help this employer are not used yet, add them as bullets under the roles that matter most for this job. Never pad: if no such fact is left, leave the CV short.`,
    },
  ];
}

// ---------------------------------------------------------------------------
// Fitting the CV to its page limit
// ---------------------------------------------------------------------------

interface Candidate {
  /** Bullet list that holds the bullet. */
  list: DraftLine[];
  index: number;
  priority: number;
  order: number;
  /** The condensed role this bullet is the last of: cutting it leaves the role its title line. */
  lastOf?: string;
}

/**
 * Bullets that may go: never the last one of a project, a side project, or a
 * role with no projects that the plan gives `full` treatment (a `condensed`
 * role can shrink to its title line), and never one with the top priority, which the writer
 * is told means "must stay" (a CV that is still too long is then reported as
 * over its page limit). `printed` is the draft as it prints, so a bullet
 * that is not printed is never a candidate, and "furthest down the page" is
 * judged where the bullet prints: the role kind's section order, then the
 * order inside the section.
 */
function cutCandidates(printed: Draft, plan: Plan, roleKind: RoleKind): Candidate[] {
  const condensed = new Set(plan.roles.filter((role) => role.treatment === "condensed").map((role) => role.roleId));
  const out: Candidate[] = [];
  let order = 0;
  const add = (list: DraftLine[] | undefined, mayEmpty: boolean, lastOf?: string): void => {
    if (!list) return;
    list.forEach((bullet, index) => {
      order += 1;
      const priority = bullet.priority ?? DEFAULT_PRIORITY;
      if (priority === MAX_PRIORITY) return;
      if (list.length > 1 || mayEmpty) out.push({ list, index, priority, order });
      else if (lastOf !== undefined) out.push({ list, index, priority, order, lastOf });
    });
  };
  const sections: Partial<Record<CvSectionId, () => void>> = {
    experience: () => {
      for (const role of printed.cv.roles) {
        add(role.bullets, (role.projects ?? []).length > 0, condensed.has(role.roleId) ? role.roleId : undefined);
        for (const project of role.projects ?? []) add(project.bullets, false);
      }
    },
    projects: () => {
      for (const project of printed.cv.sideProjects) add(project.bullets, false);
    },
  };
  for (const section of new Set(roleKind.sectionOrder)) sections[section]?.();
  // Weakest first; on a tie the one furthest down the page.
  return out.sort((a, b) => a.priority - b.priority || b.order - a.order);
}

/**
 * How many errors of each kind the check finds on each piece of text. An
 * error is named by its code and the text of the line it is on, not by the
 * line's label: when a bullet above it is cut, a line keeps its text but its
 * label moves up a place. An error that is not on a line is named by its label.
 */
function errorTally(issues: Issue[], lines: DraftLineView[]): Map<string, number> {
  const textAt = new Map(lines.map((line) => [line.where, line.text]));
  const tally = new Map<string, number>();
  for (const issue of issues) {
    if (issue.severity !== "error") continue;
    const text = textAt.get(issue.where);
    const key = JSON.stringify(text === undefined ? [issue.code, issue.where] : [issue.code, "line", text]);
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  return tally;
}

interface Fitting {
  check: (candidate: Draft, plan: Plan) => Issue[];
  /** The part of a draft that prints, sharing its bullet lists. */
  printed: (candidate: Draft, plan: Plan) => Draft;
  /** Every line of a draft under the label the check gives it. */
  lines: (candidate: Draft) => DraftLineView[];
  plan: Plan;
  roleKind: RoleKind;
}

/**
 * Copy of the draft without its `count` weakest printed bullets, or undefined
 * when nothing can go. A cut is refused when it leaves any error that was not
 * there before, even if it removes another (the bullet may hold the qualifier
 * its section needs); the bullet is kept and the next weakest is tried.
 *
 * A condensed role that loses its last bullet loses its description line too
 * and is at `line` treatment in the returned plan, which every later step
 * uses. The plan that was made still decides what the writer's draft must hold.
 */
function dropWeakest(draft: Draft, count: number, fitting: Fitting): { draft: Draft; plan: Plan } | undefined {
  const next = structuredClone(draft);
  let plan = fitting.plan;
  const tally = (): Map<string, number> => errorTally(fitting.check(next, plan), fitting.lines(next));
  let before = tally();
  let dropped = 0;
  const kept = new Set<DraftLine>();
  while (dropped < count) {
    const candidate = cutCandidates(fitting.printed(next, plan), plan, fitting.roleKind).find((entry) => !kept.has(entry.list[entry.index]));
    if (!candidate) break;
    const [removed] = candidate.list.splice(candidate.index, 1);
    const planBefore = plan;
    const emptied = next.cv.roles.find((role) => role.roleId === candidate.lastOf);
    const blurb = emptied?.blurb;
    if (emptied) {
      delete emptied.blurb;
      plan = { ...plan, roles: plan.roles.map((role) => (role.roleId === emptied.roleId ? { ...role, treatment: "line" } : role)) };
    }
    const after = tally();
    if ([...after].some(([key, times]) => times > (before.get(key) ?? 0))) {
      candidate.list.splice(candidate.index, 0, removed);
      if (emptied && blurb) emptied.blurb = blurb;
      plan = planBefore;
      kept.add(removed);
      continue;
    }
    before = after;
    dropped += 1;
  }
  return dropped > 0 ? { draft: next, plan } : undefined;
}

// ---------------------------------------------------------------------------
// The pipeline
// ---------------------------------------------------------------------------

export async function runCvPipeline(deps: CvPipelineDeps, input: CvPipelineInput): Promise<CvPipelineResult> {
  const { pack, config } = deps;
  const started = deps.now();
  const steps: StepTelemetry[] = [];
  const notes: string[] = [];
  const stepIssues: Issue[] = [];

  if (input.roleKind !== undefined && !deps.roleKinds.some((kind) => kind.id === input.roleKind)) {
    return { ok: false, error: "Unknown role kind", status: 422, steps };
  }

  const run = async <T>(step: PipelineStepName, from: ModelStep, prompt: StepPrompt, parse: (answer: string) => ParseResult<T>): Promise<StepResult<T>> => {
    const settings = config.steps[from];
    const result = await deps.runStep<T>({
      step,
      models: settings.models,
      effort: settings.effort,
      prompt,
      parse,
      maxTokens: settings.maxTokens,
      temperature: settings.temperature,
      signal: input.signal,
    });
    steps.push(...result.telemetry);
    return result;
  };

  // 1. Plan.
  const withheld = new Set((input.excludeExamples ?? []).map((name) => name.toLowerCase()));
  const examples = pack.examples.filter((example) => !withheld.has(example.name.toLowerCase()));
  const planContext: PlanContext = {
    roleKindIds: deps.roleKinds.map((kind) => kind.id),
    factIds: new Set(Object.keys(pack.facts)),
    roles: pack.roles.map((role) => ({ id: role.id, subroleIds: role.subroles.map((subrole) => subrole.id) })),
    sideProjectIds: pack.sideProjects.map((project) => project.id),
    projectHeadings: projectHeadingFacts(pack),
    exampleNames: examples.map((example) => example.name),
    maxFacts: getMaxPlanFacts(),
    ...(input.roleKind === undefined ? {} : { forcedRoleKind: input.roleKind }),
  };
  const planned = await run(
    "plan",
    "plan",
    buildPlanPrompt({
      jobDescription: input.jobDescription,
      company: input.company,
      role: input.role,
      research: input.research,
      pack,
      roleKinds: deps.roleKinds,
      minPlanWordsPercent: config.minPlanWordsPercent,
      forcedRoleKind: input.roleKind,
      examples,
      nonce: deps.nonce(),
    }),
    (answer) => parsePlan(answer, planContext)
  );
  if (!planned.ok) return failure("plan", planned.reason, steps);
  // Only fitting the page changes it: a role cut down to its title line.
  let plan = planned.data;
  const roleKind = deps.roleKinds.find((kind) => kind.id === plan.roleKind);
  if (!roleKind) return { ok: false, error: "Unknown role kind", status: 422, steps };

  // 2. Write, with the example the planner called close or, failing that, one for craft only. The
  // planner chooses only a close example: the craft example is the configured one, else the pack's
  // reference example, and never a withheld one (`examples` holds none).
  const close = plan.example.close ? examples.find((candidate) => candidate.name === plan.example.name) : undefined;
  const craftName = (config.craftExample || pack.referenceExample || "").toLowerCase();
  const example = close ?? examples.find((candidate) => candidate.name.toLowerCase() === craftName);
  const exampleIsClose = close !== undefined;
  if (example && !exampleIsClose) {
    notes.push(`No finished example is close to this kind of role. The "${example.name}" example was shown to the writer for craft only (structure and level of detail), not for content.`);
  }
  const wants = { wantLetter: input.wantLetter, wantReply: input.wantReply };
  const written = await run(
    "write",
    "write",
    buildWritePrompt({
      jobDescription: input.jobDescription,
      research: input.research,
      plan,
      pack,
      roleKind,
      examples: example ? [example] : [],
      exampleIsClose,
      ...wants,
      nonce: deps.nonce(),
    }),
    (answer) => parseDraft(answer, wants)
  );
  if (!written.ok) return failure("write", written.reason, steps);
  /**
   * Every draft a model returns passes through here before anything reads it:
   * the letter's greeting and closing cite no fact and are not verified, so
   * they are put in closed form.
   */
  const inClosedForm = (answered: Draft): Draft => {
    if (!answered.letter) return answered;
    const { letter, replaced } = closeLetterForms(answered.letter, input, config.letterForms);
    for (const field of replaced) {
      const note = `The letter's ${field} was not in an allowed form, so the default ${field} was used.`;
      if (!notes.includes(note)) notes.push(note);
    }
    return { ...answered, letter };
  };
  let draft = inClosedForm(written.data);

  // 3. Check in code.
  const check = (candidate: Draft): Issue[] => deps.check(candidate, plan, roleKind, input);
  // What the reviewer and the verifier read, and what may be cut: the part of a draft that prints.
  const printed = (candidate: Draft): Draft => printedDraft(candidate, plan, pack, roleKind);
  const printedLines = (candidate: Draft): DraftLineView[] => listDraftLines(printed(candidate), pack);
  const short = (candidate: Draft): Issue[] => underTarget(printedLines(candidate), roleKind, config.minCvWordsPercent);
  const firstIssues = [...check(draft), ...short(draft)];

  /** Whether the .docx builders would print the documents made from a draft: the same guard they apply. */
  const canPrint = (candidate: Draft): boolean => {
    const { cv, letter } = assembleDocuments(candidate, plan, pack, roleKind);
    try {
      toPrintableText({ cv, letter });
      return true;
    } catch {
      return false;
    }
  };

  // 4. Review in a fresh context: the job, the draft and the facts, not the plan.
  let problems: ReviewProblem[] = [];
  const reviewedLines = printedLines(draft);
  const reviewed = await run(
    "review",
    "review",
    buildReviewPrompt({
      jobDescription: input.jobDescription,
      research: input.research,
      draft: printed(draft),
      pack,
      factIds: plan.factIds,
      skillEvidence: deps.skillEvidence(printed(draft), plan),
      nonce: deps.nonce(),
    }),
    (answer) =>
      parseReview(answer, {
        max: getMaxReviewProblems(),
        blockingKinds: config.blockingReviewKinds,
        draftLines: reviewedLines.map((line) => line.text),
        labels: new Set(reviewedLines.map((line) => line.where)),
      })
  );
  if (reviewed.ok) {
    problems = reviewed.data;
  } else if (reviewed.reason === "aborted") {
    return failure("review", reviewed.reason, steps);
  } else {
    stepIssues.push({ code: "step_failed", severity: "error", where: REVIEW_WHERE, message: "The review step did not complete, so this draft was not reviewed." });
  }

  // 5. Revise once, then check again. A revision that checks worse, or that could not be printed, is not kept.
  if (firstIssues.length > 0 || problems.length > 0) {
    // A short CV is a warning and never blocks, so losing a revision asked for only because of it does not either.
    const onlyShort = problems.length === 0 && firstIssues.every((issue) => issue.code === "cv_under_target");
    const revisionLost = (what: string): void => {
      stepIssues.push(
        onlyShort
          ? { code: "step_failed", severity: "warn", where: "revise", message: `${what}, so the draft was kept at the length it had.` }
          : { code: "step_failed", severity: "error", where: "revise", message: `${what}, so the problems found were not fixed.` }
      );
    };
    const revised = await run(
      "revise",
      "revise",
      buildRevisePrompt({ jobDescription: input.jobDescription, research: input.research, plan, pack, roleKind, draft, issues: firstIssues, problems, ...wants, nonce: deps.nonce() }),
      (answer) => parseDraft(answer, wants)
    );
    const revision = revised.ok ? inClosedForm(revised.data) : undefined;
    if (revision) {
      if (!canPrint(revision)) {
        revisionLost("The revision held text that cannot be printed and was not kept");
      } else if (errorCount(check(revision)) <= errorCount(firstIssues)) {
        draft = revision;
      } else {
        notes.push("The revision was not kept: it failed more checks than the first draft.");
      }
    } else if (!revised.ok && revised.reason === "aborted") {
      return failure("revise", revised.reason, steps);
    } else {
      revisionLost("The revision step did not complete");
    }
  }

  // 6. Render and fit the layout. Only words are cut; type, margins and spacing never change.
  const layoutIssues: Issue[] = [];
  const unverified = (where: string, message: string): void => {
    layoutIssues.push({ code: "layout_unverified", severity: config.requireLayout ? "error" : "warn", where, message });
  };
  const orphans = (where: string, inspection: PdfInspection): void => {
    for (const orphan of inspection.orphans) {
      layoutIssues.push({ code: "orphan_line", severity: "warn", where, message: `Page ${orphan.page} has a line holding only "${orphan.text}".` });
    }
  };

  // The model steps stop on the caller's signal themselves. Building and laying out call no model,
  // so the signal is read here: a cancelled run renders nothing more.
  const cancelled = (): boolean => input.signal?.aborted === true;
  if (cancelled()) return failure("trim", "aborted", steps);

  let built;
  let cvLayout: LayoutResult;
  let letterLayout: LayoutResult | undefined;
  try {
    built = await deps.build(draft, plan, roleKind);
    cvLayout = await deps.layout(built.cvDocx);
    for (let trims = 0; trims < config.maxTrims && cvLayout.ok && cvLayout.inspection.pages > roleKind.maxCvPages; trims += 1) {
      if (cancelled()) return failure("trim", "aborted", steps);
      const { pages, lastPageLines } = cvLayout.inspection;
      const count = pages > roleKind.maxCvPages + 1 ? config.trimBatch : Math.max(1, Math.floor(lastPageLines / config.trimLinesPerBullet));
      const shorter = dropWeakest(draft, count, {
        check: (candidate, fitted) => deps.check(candidate, fitted, roleKind, input),
        printed: (candidate, fitted) => printedDraft(candidate, fitted, pack, roleKind),
        lines: (candidate) => listDraftLines(candidate, pack),
        plan,
        roleKind,
      });
      if (!shorter) break;
      ({ draft, plan } = shorter);
      built = await deps.build(draft, plan, roleKind);
      cvLayout = await deps.layout(built.cvDocx);
    }

    if (cancelled()) return failure("trim", "aborted", steps);
    if (built.letterDocx) {
      letterLayout = await deps.layout(built.letterDocx);
      if (letterLayout.ok && letterLayout.inspection.pages > config.maxLetterPages) {
        const overrun: Issue = {
          code: "letter_over_page_limit",
          severity: "error",
          where: "layout.letter",
          message: `The letter prints on ${letterLayout.inspection.pages} pages; the limit is ${config.maxLetterPages}. Cut its weakest sentences until it fits. Change nothing in the CV.`,
        };
        const trimmed = await run(
          "trim",
          "revise",
          buildRevisePrompt({ jobDescription: input.jobDescription, research: input.research, plan, pack, roleKind, draft, issues: [overrun], problems: [], ...wants, nonce: deps.nonce() }),
          (answer) => parseDraft(answer, wants)
        );
        if (!trimmed.ok && trimmed.reason === "aborted") return failure("trim", trimmed.reason, steps);
        const shortened = trimmed.ok ? inClosedForm(trimmed.data).letter : undefined;
        if (shortened) {
          // Only the letter is taken: the CV already fits and has been checked.
          const candidate: Draft = { ...draft, letter: shortened };
          // A letter that could not be printed, or that takes the two answers together over the limits
          // one draft must keep, is not taken either: the overrun stays and is reported.
          if (canPrint(candidate) && parseDraft(JSON.stringify(candidate), wants).ok && errorCount(check(candidate)) <= errorCount(check(draft))) {
            const rebuilt = await deps.build(candidate, plan, roleKind);
            const refit = rebuilt.letterDocx ? await deps.layout(rebuilt.letterDocx) : undefined;
            if (refit?.ok && refit.inspection.pages <= config.maxLetterPages) {
              draft = candidate;
              built = rebuilt;
              letterLayout = refit;
            }
          }
        }
      }
    }
  } catch {
    // The check tells the reviser about text the builders refuse; this is a draft that kept it anyway.
    // Codes and location labels are built by code, so the error holds none of the draft's text.
    const failed = [...new Set(check(draft).filter((issue) => issue.severity === "error").map((issue) => `${issue.code} at ${issue.where}`))];
    const detail = failed.length > 0 ? ` (failed checks: ${failed.join(", ")})` : "";
    return { ok: false, error: `The documents could not be built from the draft${detail}`, status: 422, steps };
  }

  // 7. Verify the text that will be sent, line by line, against the facts it cites. The code check
  // cannot judge meaning; this step does.
  const claimLinesOf = (candidate: Draft): DraftLineView[] => {
    const shown = printed(candidate);
    return listClaimLines(shown, pack, deps.skillEvidence(shown, plan));
  };
  const blocking = (problem: ReviewProblem): boolean => config.blockingReviewKinds.includes(problem.kind);
  const verdicts: Verdicts = new Map();
  const claimLines = claimLinesOf(draft);
  const verified = await run(
    "verify",
    "verify",
    buildVerifyPrompt({ jobDescription: input.jobDescription, research: input.research, draft: printed(draft), pack, skillEvidence: deps.skillEvidence(printed(draft), plan), nonce: deps.nonce() }),
    (answer) => parseVerify(answer, claimLines.map((line) => line.where))
  );
  if (verified.ok) {
    recordVerdicts(verdicts, claimLines, undefined, verified.data);
  } else if (verified.reason === "aborted") {
    return failure("verify", verified.reason, steps);
  } else {
    stepIssues.push({ code: "step_failed", severity: "error", where: "verify", message: "The verify step did not complete, so the lines were not checked against their evidence." });
  }

  // The repair below is not shown the reviewer's problems and clears none, so what it starts from is kept.
  const linesBeforeRepair = printedLines(draft);

  // 8. Repair once the lines still at fault (a code check error or a failed verdict), each on its
  // own, and verify again what changed. Without the first verdicts nothing vouches for the lines a
  // repair leaves alone, so then there is none.
  if (verified.ok) {
    const repaired = await repairOnce(
      {
        pack,
        plan,
        input,
        settings: config.repair,
        maxCvPages: roleKind.maxCvPages,
        maxLetterPages: config.maxLetterPages,
        check,
        printed,
        acceptable: (candidate) => canPrint(candidate) && parseDraft(JSON.stringify(candidate), wants).ok,
        skillEvidence: (shown) => deps.skillEvidence(shown, plan),
        mayShorten: deps.mayShorten,
        render: async (candidate) => {
          try {
            // A cancelled run builds and lays out nothing more; the repair reads the signal before it uses the result.
            const rebuilt = await deps.build(candidate, plan, roleKind);
            if (cancelled()) return undefined;
            const cv = await deps.layout(rebuilt.cvDocx);
            if (cancelled()) return undefined;
            const letter = rebuilt.letterDocx ? await deps.layout(rebuilt.letterDocx) : undefined;
            return { draft: candidate, built: rebuilt, cvLayout: cv, ...(letter ? { letterLayout: letter } : {}) };
          } catch {
            return undefined;
          }
        },
        run: (step, prompt, parse) => run(step, step, prompt, parse),
        nonce: deps.nonce,
        cancelled,
      },
      { draft, built, cvLayout, ...(letterLayout ? { letterLayout } : {}) },
      verdicts,
      check(draft)
    );
    if (!repaired.ok) return failure(repaired.step, "aborted", steps);
    ({ draft, built, cvLayout, letterLayout } = repaired.rendering);
    notes.push(...repaired.notes);
    stepIssues.push(...repaired.issues);
  }

  // The reviewer's problems, each reported once. One that the revision and the cuts left in place stands
  // whatever the repaired line says: dropping a quoted word answers no problem, and no check can confirm
  // that a rewrite did. The repair moves no line, so its label still names the same line. One that was
  // gone stands again when the repair wrote its quoted words back.
  const linesReturned = printedLines(draft);
  const standingProblems = problems.flatMap((problem) => {
    const stood = unresolvedProblems([problem], reviewedLines, linesBeforeRepair);
    return stood.length > 0 ? stood : unresolvedProblems([problem], reviewedLines, linesReturned);
  });

  // Every claim line of the draft that is returned is reported unless a verdict passed exactly what it says and cites now.
  const verifyIssues: Issue[] = verified.ok ? verdictIssues(verdicts, claimLinesOf(draft)) : [];
  for (const issue of verifyIssues) {
    if (issue.code === "claim_unsupported") notes.push(`unsupported at ${issue.where}: ${issue.message}`);
  }

  if (!cvLayout.ok) {
    unverified("layout.cv", `The CV's layout could not be checked: ${cvLayout.error}.`);
  } else {
    if (cvLayout.inspection.pages > roleKind.maxCvPages) {
      layoutIssues.push({
        code: "cv_over_page_limit",
        severity: "error",
        where: "layout.cv",
        message: `The CV prints on ${cvLayout.inspection.pages} pages; the limit for this kind of role is ${roleKind.maxCvPages}.`,
      });
    }
    orphans("layout.cv", cvLayout.inspection);
  }
  if (letterLayout && !letterLayout.ok) {
    unverified("layout.letter", `The letter's layout could not be checked: ${letterLayout.error}.`);
  } else if (letterLayout?.ok) {
    if (letterLayout.inspection.pages > config.maxLetterPages) {
      layoutIssues.push({
        code: "letter_over_page_limit",
        severity: "error",
        where: "layout.letter",
        message: `The letter prints on ${letterLayout.inspection.pages} pages; the limit is ${config.maxLetterPages}.`,
      });
    }
    orphans("layout.letter", letterLayout.inspection);
  }

  // 9. Result.
  const reviewIssues: Issue[] = standingProblems.map((problem) => ({
    code: "review_unresolved",
    severity: blocking(problem) ? "error" : "warn",
    where: problem.where,
    message: problem.problem,
  }));
  const issues = [...check(draft), ...short(draft), ...stepIssues, ...reviewIssues, ...verifyIssues, ...layoutIssues];

  const rendered = (docx: Buffer, layout: LayoutResult | undefined): RenderedDocument => ({
    docxBase64: docx.toString("base64"),
    ...(layout?.ok && input.wantPdf ? { pdfBase64: layout.pdf.toString("base64") } : {}),
    ...(layout?.ok ? { pages: layout.inspection.pages } : {}),
  });

  return {
    ok: true,
    status: issues.some((issue) => issue.severity === "error") ? "needs_review" : "ready",
    issues,
    cv: rendered(built.cvDocx, cvLayout),
    ...(built.letterDocx ? { letter: rendered(built.letterDocx, letterLayout) } : {}),
    ...(built.letterText === undefined ? {} : { letterText: built.letterText }),
    ...(draft.reply ? { replyText: draft.reply.text } : {}),
    curatedJson: built.curatedJson,
    gaps: plan.gaps,
    reviewerNotes: [
      ...standingProblems.map((problem) => `${problem.kind} at ${problem.where === REVIEW_WHERE ? "the draft" : problem.where}: ${problem.problem}${problem.fix ? ` Suggested: ${problem.fix}` : ""}`),
      ...notes,
    ],
    roleKind: roleKind.id,
    exampleUsed: example?.name ?? null,
    steps,
    totals: {
      ms: deps.now() - started,
      promptTokens: steps.reduce((sum, step) => sum + step.promptTokens, 0),
      completionTokens: steps.reduce((sum, step) => sum + step.completionTokens, 0),
      estCostUsd: steps.reduce((sum, step) => sum + step.estCostUsd, 0),
    },
  };
}
