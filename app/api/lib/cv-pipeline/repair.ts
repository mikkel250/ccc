/**
 * The one line-level repair that follows the verify step. A fault found on
 * the final text used to have no remedy, because the only revision was
 * already spent; here the lines at fault are rewritten once, each on its own,
 * and every replacement is checked in code and verified before it is kept.
 *
 * The rule this module keeps: every claim line of the draft that is returned
 * has a verify verdict on exactly the label, text, citations and evidence it
 * ends up with, or the draft goes back to what it was before the repair.
 * Nothing here loosens the code check or the verifier; a replacement is only
 * ever held to more.
 *
 * Privacy: drafts, prompts and issue messages are private. This module logs
 * nothing, and the notes and issues it returns name lines by label only.
 */
import { getEnvBoundedInt } from "../../../../lib/env";
import type { SkillEvidence } from "./check";
import { parseRepair, parseVerify, type ParseResult } from "./parse";
import type { BuiltDocuments, LayoutResult } from "./pipeline";
import {
  buildRepairPrompt,
  buildVerifyPrompt,
  listClaimLines,
  listReplaceableLines,
  type DraftLineView,
  type RepairLineView,
  type ReplaceableLine,
  type StepPrompt,
} from "./prompts";
import type { StepResult } from "./step-runner";
import type { CvPipelineInput, Draft, Issue, LineReplacement, Pack, Plan, ReviewProblem, UnsupportedLine } from "./types";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface RepairSettings {
  /** Most lines one repair call is asked about. 0 turns the repair off. */
  maxLines: number;
}

const MAX_REPAIR_LINES_LIMIT = 200;

/** A value that is not a whole number in range throws. */
export function getRepairSettings(): RepairSettings {
  return { maxLines: getEnvBoundedInt("CV_PIPELINE_REPAIR_MAX_LINES", 20, 0, MAX_REPAIR_LINES_LIMIT) };
}

// ---------------------------------------------------------------------------
// Verdicts
// ---------------------------------------------------------------------------

/**
 * Every verdict the verify step has given in this run, by what it was given
 * on (`verdictKeys`). `null` is "supported". A line whose label, text,
 * citations or evidence has changed since has a new key and so no verdict.
 */
export type Verdicts = Map<string, UnsupportedLine | null>;

const HEADLINE_WHERE = "cv.headline";

/**
 * What a verdict on each claim line of one draft was given on: the label
 * (it says which role's title and years stand behind the line), the text,
 * the cited facts and, for a skill group, its unlisted skills. The headline
 * cites nothing and is judged against the roles and every fact the draft
 * cites, so those facts are part of what its verdict was given on.
 */
function verdictKeys(lines: DraftLineView[]): { line: DraftLineView; key: string }[] {
  const cited = [...new Set(lines.flatMap((line) => line.factIds))].sort();
  return lines.map((line) => ({
    line,
    key: JSON.stringify([line.where, line.text, line.factIds, line.unlistedSkills ?? [], line.where === HEADLINE_WHERE ? cited : []]),
  }));
}

/**
 * Records one verify answer. `lines` are all the claim lines of the draft
 * that was verified, `judged` the labels the answer covers (absent: all of
 * them) and `unsupported` the lines it failed.
 */
export function recordVerdicts(verdicts: Verdicts, lines: DraftLineView[], judged: ReadonlySet<string> | undefined, unsupported: UnsupportedLine[]): void {
  for (const { line, key } of verdictKeys(lines)) {
    if (judged && !judged.has(line.where)) continue;
    verdicts.set(key, unsupported.find((entry) => entry.where === line.where) ?? null);
  }
}

/** The claim lines of a draft that have no verdict on exactly what they say and cite now. */
export function withoutVerdict(verdicts: Verdicts, lines: DraftLineView[]): DraftLineView[] {
  return verdictKeys(lines).flatMap(({ line, key }) => (verdicts.has(key) ? [] : [line]));
}

/**
 * What the verdicts say about the draft that is returned: an error for every
 * claim line judged to say more than its evidence, and an error for any line
 * that has no verdict on its final text, so such a line can never be `ready`.
 */
export function verdictIssues(verdicts: Verdicts, lines: DraftLineView[]): Issue[] {
  return verdictKeys(lines).flatMap(({ line, key }): Issue[] => {
    const verdict = verdicts.get(key);
    if (verdict === null) return [];
    if (verdict === undefined) {
      return [{ code: "step_failed", severity: "error", where: line.where, message: "This line changed after the verify step and was not checked against its evidence." }];
    }
    const said = verdict.quote ? `"${verdict.quote}" says more than its evidence.` : "This line says more than its evidence.";
    return [{ code: "claim_unsupported", severity: "error", where: line.where, message: `${said}${verdict.reason ? ` ${verdict.reason}` : ""}` }];
  });
}

// ---------------------------------------------------------------------------
// Choosing the lines
// ---------------------------------------------------------------------------

/** One thing wrong with one line, in the words the repair prompt shows. */
export interface LineFault {
  where: string;
  report: string;
}

/**
 * The lines to ask the repair step about: those with a fault that are one
 * draft line each, in print order, at most `settings.maxLines`. A fault on
 * anything else (the headline, a skill group, a whole entry) is not listed
 * and stays an error.
 */
export function selectRepairLines(lines: ReplaceableLine[], faults: LineFault[], settings: RepairSettings): RepairLineView[] {
  const selected = lines.flatMap((entry): RepairLineView[] => {
    const reports = faults.filter((fault) => fault.where === entry.where).map((fault) => fault.report);
    if (reports.length === 0) return [];
    return [{ where: entry.where, text: entry.line.text, factIds: entry.line.factIds, ...(entry.scopes ? { scopes: entry.scopes } : {}), faults: reports }];
  });
  return selected.slice(0, settings.maxLines);
}

// ---------------------------------------------------------------------------
// Taking the replacements
// ---------------------------------------------------------------------------

export interface ReplacementRules {
  check: (draft: Draft) => Issue[];
  /** The replaceable lines of a draft that print, as the draft's own objects (`listReplaceableLines` over `printedDraft`). */
  replaceable: (draft: Draft) => ReplaceableLine[];
  /** Whether the builders would print the draft and it keeps the limits one draft must keep. */
  acceptable: (draft: Draft) => boolean;
}

/** How many errors of each code the check finds at each place. A repair moves no line, so a place is named by its label. */
function errorsByPlace(issues: Issue[]): Map<string, Map<string, number>> {
  const places = new Map<string, Map<string, number>>();
  for (const issue of issues) {
    if (issue.severity !== "error") continue;
    const codes = places.get(issue.where) ?? new Map<string, number>();
    codes.set(issue.code, (codes.get(issue.code) ?? 0) + 1);
    places.set(issue.where, codes);
  }
  return places;
}

function total(codes: Map<string, number> | undefined): number {
  return [...(codes ?? new Map<string, number>()).values()].reduce((sum, count) => sum + count, 0);
}

/**
 * True when a replacement at `where` made the check worse: the line itself
 * has more errors than it had, or any other place has more errors of some
 * code (the same rule as a cut to fit the page: trading one failure for a
 * new one somewhere else is refused even when the count stays level).
 */
function checksWorse(before: Map<string, Map<string, number>>, after: Map<string, Map<string, number>>, where: string): boolean {
  for (const [place, codes] of after) {
    if (place === where) {
      if (total(codes) > total(before.get(place))) return true;
      continue;
    }
    for (const [code, count] of codes) {
      if (count > (before.get(place)?.get(code) ?? 0)) return true;
    }
  }
  return false;
}

/**
 * The draft with each replacement taken or refused on its own, in the order
 * given, and the labels of those taken. One is taken only when its line still
 * prints, the draft stays acceptable, its line has no more check errors than
 * before and no other place gains one. A bullet keeps its priority.
 */
export function applyReplacements(draft: Draft, replacements: LineReplacement[], rules: ReplacementRules): { draft: Draft; replaced: string[] } {
  let current = draft;
  let before = errorsByPlace(rules.check(current));
  const replaced: string[] = [];
  for (const replacement of replacements) {
    const candidate = structuredClone(current);
    const target = rules.replaceable(candidate).find((entry) => entry.where === replacement.where);
    if (!target) continue;
    const same = target.line.text === replacement.text && target.line.factIds.join("\n") === replacement.factIds.join("\n");
    if (same) continue;
    target.line.text = replacement.text;
    target.line.factIds = [...replacement.factIds];
    if (!rules.acceptable(candidate)) continue;
    const after = errorsByPlace(rules.check(candidate));
    if (checksWorse(before, after, replacement.where)) continue;
    current = candidate;
    before = after;
    replaced.push(replacement.where);
  }
  return { draft: current, replaced };
}

// ---------------------------------------------------------------------------
// Page limits
// ---------------------------------------------------------------------------

/** A draft with the documents built from it and their layouts. */
export interface Rendering {
  draft: Draft;
  built: BuiltDocuments;
  cvLayout: LayoutResult;
  letterLayout?: LayoutResult;
}

/**
 * Whether a document still fits after a repair as it did before: on no more
 * pages than its limit, or than it already took when it was over. A layout
 * that could be checked before must still be checkable.
 */
function fitsAsBefore(before: LayoutResult | undefined, after: LayoutResult | undefined, limit: number): boolean {
  if (!after) return !before;
  if (!after.ok) return before !== undefined && !before.ok;
  return after.inspection.pages <= (before?.ok ? Math.max(limit, before.inspection.pages) : limit);
}

// ---------------------------------------------------------------------------
// The step
// ---------------------------------------------------------------------------

export interface RepairContext {
  pack: Pack;
  plan: Plan;
  input: CvPipelineInput;
  settings: RepairSettings;
  maxCvPages: number;
  maxLetterPages: number;
  /** The code check. */
  check: (draft: Draft) => Issue[];
  /** The part of a draft that prints, sharing its lines with the draft (`printedDraft`). */
  printed: (draft: Draft) => Draft;
  /** Whether the builders would print the draft and it keeps the limits one draft must keep. */
  acceptable: (draft: Draft) => boolean;
  /** The unlisted skills of a printed draft with the facts that mention them. */
  skillEvidence: (printed: Draft) => SkillEvidence[];
  /** Builds a draft's documents and lays them out. Undefined when they cannot be built. */
  render: (draft: Draft) => Promise<Rendering | undefined>;
  /** One model step, recorded in the run's telemetry. */
  run: <T>(step: "repair" | "verify", prompt: StepPrompt, parse: (answer: string) => ParseResult<T>) => Promise<StepResult<T>>;
  nonce: () => string;
  cancelled: () => boolean;
}

/** What was at fault in the draft the verify step read. */
export interface RepairFindings {
  /** The code check's issues. */
  checkIssues: Issue[];
  /** The reviewer's problems of a blocking kind that still stand, each at the line that holds its words. */
  blockingProblems: ReviewProblem[];
}

export type RepairOutcome =
  /** The caller's signal fired during `step`. */
  | { ok: false; step: "repair" | "verify" }
  /** `rendering` is the repaired draft, or the one passed in when the repair was not made or not kept. */
  | { ok: true; rendering: Rendering; notes: string[]; issues: Issue[] };

function notCompleted(message: string): Issue {
  return { code: "step_failed", severity: "warn", where: "repair", message };
}

/**
 * Repairs, once, the lines of `first` that are at fault. `verdicts` holds the
 * verify step's verdicts on `first` and is given those of the second verify.
 *
 * The repaired draft is returned only when every replacement passed
 * `applyReplacements`, the documents still fit their pages, and the verify
 * step gave a verdict on every claim line whose text, citations or evidence
 * changed, and no more errors are left than before. Otherwise `first` is
 * returned as it was, with its verdicts and its faults. A replacement the second verify fails keeps its error: there is no
 * second repair.
 */
export async function repairOnce(ctx: RepairContext, first: Rendering, verdicts: Verdicts, findings: RepairFindings): Promise<RepairOutcome> {
  const unchanged = (notes: string[] = [], issues: Issue[] = []): RepairOutcome => ({ ok: true, rendering: first, notes, issues });
  if (ctx.settings.maxLines === 0) return unchanged();

  const claimLines = (draft: Draft): DraftLineView[] => {
    const printed = ctx.printed(draft);
    return listClaimLines(printed, ctx.pack, ctx.skillEvidence(printed));
  };
  const replaceable = (draft: Draft): ReplaceableLine[] => listReplaceableLines(ctx.printed(draft), ctx.pack);

  const faults: LineFault[] = [
    ...[...findings.checkIssues, ...verdictIssues(verdicts, claimLines(first.draft))]
      .filter((issue) => issue.severity === "error")
      .map((issue) => ({ where: issue.where, report: `[${issue.code}] ${issue.message}` })),
    ...findings.blockingProblems.map((problem) => ({
      where: problem.where,
      report: `[reviewer: ${problem.kind}] "${problem.quote}": ${problem.problem}${problem.fix ? ` Suggested: ${problem.fix}` : ""}`,
    })),
  ];
  const lines = selectRepairLines(replaceable(first.draft), faults, ctx.settings);
  if (lines.length === 0) return unchanged();

  const labels = lines.map((line) => line.where);
  const answered = await ctx.run(
    "repair",
    buildRepairPrompt({ jobDescription: ctx.input.jobDescription, research: ctx.input.research, plan: ctx.plan, pack: ctx.pack, lines, nonce: ctx.nonce() }),
    (answer) => parseRepair(answer, labels)
  );
  if (!answered.ok) {
    if (answered.reason === "aborted") return { ok: false, step: "repair" };
    return unchanged([], [notCompleted("The repair step did not complete, so the lines at fault were left as they were.")]);
  }

  const applied = applyReplacements(first.draft, answered.data, { check: ctx.check, replaceable, acceptable: ctx.acceptable });
  if (applied.replaced.length === 0) return unchanged(["The repair step gave no replacement that passed the checks, so the lines at fault were left as they were."]);

  if (ctx.cancelled()) return { ok: false, step: "repair" };
  const repaired = await ctx.render(applied.draft);
  const fits =
    repaired !== undefined &&
    fitsAsBefore(first.cvLayout, repaired.cvLayout, ctx.maxCvPages) &&
    fitsAsBefore(first.letterLayout, repaired.letterLayout, ctx.maxLetterPages);
  if (!repaired || !fits) return unchanged(["The repair was not kept: with its lines the documents could not be built or no longer fit their pages."]);

  const repairedLines = claimLines(repaired.draft);
  const pending = withoutVerdict(verdicts, repairedLines);
  if (pending.length > 0) {
    const asked = pending.map((line) => line.where);
    const printed = ctx.printed(repaired.draft);
    const verified = await ctx.run(
      "verify",
      buildVerifyPrompt({
        jobDescription: ctx.input.jobDescription,
        research: ctx.input.research,
        draft: printed,
        pack: ctx.pack,
        skillEvidence: ctx.skillEvidence(printed),
        only: new Set(asked),
        nonce: ctx.nonce(),
      }),
      (answer) => parseVerify(answer, asked)
    );
    if (!verified.ok) {
      if (verified.reason === "aborted") return { ok: false, step: "verify" };
      return unchanged([], [notCompleted("The lines the repair step changed could not be verified, so the repair was not kept.")]);
    }
    recordVerdicts(verdicts, repairedLines, new Set(asked), verified.data);
  }

  const faultsLeft = (draft: Draft): number => [...ctx.check(draft), ...verdictIssues(verdicts, claimLines(draft))].filter((issue) => issue.severity === "error").length;
  if (faultsLeft(repaired.draft) > faultsLeft(first.draft)) return unchanged(["The repair was not kept: it left more lines at fault than before."]);

  return { ok: true, rendering: repaired, notes: [`Repaired after the final checks, then checked and verified again: ${applied.replaced.join(", ")}.`], issues: [] };
}
