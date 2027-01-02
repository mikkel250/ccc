/**
 * The one line-level repair that follows the verify step. A fault found on
 * the final text used to have no remedy, because the only revision was
 * already spent; here the lines at fault are rewritten once, each on its own,
 * and every replacement is checked in code and verified before it is kept.
 * The same call shortens plain sound lines that print ending in a single word.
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
import { normaliseText } from "./text-signals";
import type { CvPipelineInput, Draft, Issue, LineReplacement, Pack, PdfInspection, Plan, UnsupportedLine } from "./types";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface RepairSettings {
  /** Most lines one repair call is asked about. 0 turns the repair off. */
  maxLines: number;
  /**
   * Fewest sound lines ending in a single word that get a repair call when no
   * line is at fault. With a line at fault they are sent along whatever their
   * number. 0: such lines are never sent.
   */
  minOrphans: number;
}

const MAX_REPAIR_LINES_LIMIT = 200;

/** A value that is not a whole number in range throws. */
export function getRepairSettings(): RepairSettings {
  return {
    maxLines: getEnvBoundedInt("CV_PIPELINE_REPAIR_MAX_LINES", 20, 0, MAX_REPAIR_LINES_LIMIT),
    minOrphans: getEnvBoundedInt("CV_PIPELINE_REPAIR_MIN_ORPHANS", 4, 0, MAX_REPAIR_LINES_LIMIT),
  };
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

/** Text as it is compared with a printed paragraph: compatibility forms folded, each run of white space one space. */
function printedForm(text: string): string {
  return text.normalize("NFKC").split(/\s+/).filter((word) => word !== "").join(" ");
}

/**
 * The lines of one document (labels starting `cv.` or `letter.`) that print
 * ending in a single word, each with that word. A one-word last line is tied
 * to a line only when its paragraph is the text of exactly one line of the
 * document; otherwise which line to shorten is not known and it is skipped.
 */
export function orphanLines(lines: ReplaceableLine[], document: "cv." | "letter.", orphans: PdfInspection["orphans"]): Map<string, string> {
  const inDocument = lines.filter((entry) => entry.where.startsWith(document));
  const found = new Map<string, string>();
  for (const orphan of orphans) {
    const paragraph = printedForm(orphan.paragraph);
    const matches = inDocument.filter((entry) => printedForm(entry.line.text) === paragraph);
    if (matches.length === 1) found.set(matches[0].where, orphan.text);
  }
  return found;
}

/**
 * The lines to ask the repair step about, at most `settings.maxLines`: first
 * those with a fault that are one draft line each, in print order, then the
 * sound lines that end in a single word (`orphans`: label to word), which are
 * only to be shortened. A sound line is listed only when `mayShorten` says its
 * text holds nothing a shorter wording could lose; any other keeps its
 * single-word last line. Sound lines alone are listed only when there are at
 * least `settings.minOrphans`. A line at fault is listed for its fault alone,
 * whatever its last line holds. A fault on anything else (the headline, a
 * skill group, a whole entry) is not listed and stays an error.
 */
export function selectRepairLines(
  lines: ReplaceableLine[],
  faults: LineFault[],
  orphans: ReadonlyMap<string, string>,
  settings: RepairSettings,
  mayShorten: (text: string) => boolean
): RepairLineView[] {
  const atFault: RepairLineView[] = [];
  const sound: RepairLineView[] = [];
  for (const entry of lines) {
    const reports = faults.filter((fault) => fault.where === entry.where).map((fault) => fault.report);
    const orphan = reports.length === 0 && settings.minOrphans > 0 && mayShorten(entry.line.text) ? orphans.get(entry.where) : undefined;
    if (reports.length === 0 && orphan === undefined) continue;
    (reports.length > 0 ? atFault : sound).push({
      where: entry.where,
      text: entry.line.text,
      factIds: entry.line.factIds,
      ...(entry.scopes ? { scopes: entry.scopes } : {}),
      faults: reports,
      ...(orphan === undefined ? {} : { orphan }),
    });
  }
  if (atFault.length === 0 && sound.length < settings.minOrphans) return [];
  return [...atFault, ...sound].slice(0, settings.maxLines);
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
 * The words of `text` with the signs that change what it says: ~ + % # < >, a
 * currency sign and a decimal point (`30` and `30+`, `C` and `C++`, `12` and
 * `1.2` differ). Spacing, letter case, the comma in `12,000` and every other
 * mark are left out. `wordChars` leaves the signs out too, which is right for
 * following a reviewer's quote but not for telling two claims apart.
 */
function claimChars(text: string): string {
  return normaliseText(text)
    .toLowerCase()
    .replace(/\.(?!\p{N})|[^\p{L}\p{N}\p{Sc}.+~%#<>]+/gu, "");
}

/**
 * True when a replacement says what its line already says: the same words and
 * meaning-bearing signs (`claimChars`) on the same facts. A comma, a capital
 * or a space is no repair, and taking one would ask the verifier for a second
 * opinion on a claim it has already judged.
 */
function sameClaim(line: { text: string; factIds: string[] }, replacement: LineReplacement): boolean {
  const cited = (factIds: string[]): string => [...factIds].sort().join("\n");
  return claimChars(line.text) === claimChars(replacement.text) && cited(line.factIds) === cited(replacement.factIds);
}

/**
 * The draft with each replacement taken or refused on its own, in the order
 * given, and the labels of those taken. One is taken only when it changes a
 * word, a meaning-bearing sign or a citation of its line (`sameClaim`), its line still prints, the
 * draft stays acceptable, its line has no more check errors than before and
 * no other place gains one. A bullet keeps its priority.
 */
export function applyReplacements(draft: Draft, replacements: LineReplacement[], rules: ReplacementRules): { draft: Draft; replaced: string[] } {
  let current = draft;
  let before = errorsByPlace(rules.check(current));
  const replaced: string[] = [];
  for (const replacement of replacements) {
    const candidate = structuredClone(current);
    const target = rules.replaceable(candidate).find((entry) => entry.where === replacement.where);
    if (!target) continue;
    if (sameClaim(target.line, replacement)) continue;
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
  /** Whether a sound line holds nothing a shorter wording could lose: no number, period, hedge, status, negation or absolute. */
  mayShorten: (text: string) => boolean;
  /** Builds a draft's documents and lays them out. Undefined when they cannot be built, or when the run was cancelled meanwhile. */
  render: (draft: Draft) => Promise<Rendering | undefined>;
  /** One model step, recorded in the run's telemetry. */
  run: <T>(step: "repair" | "verify", prompt: StepPrompt, parse: (answer: string) => ParseResult<T>) => Promise<StepResult<T>>;
  nonce: () => string;
  cancelled: () => boolean;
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
 * Repairs, once, the lines of `first` that are at fault, and in the same call
 * asks for sound lines that print ending in a single word to be shortened.
 * `verdicts` holds the verify step's verdicts on `first` and is given those
 * of the second verify. `checkIssues` are the code check's issues on `first`.
 *
 * A fault is a code check error or a failed verdict, and nothing else. The
 * reviewer's problems are not sent: whether one has been answered is a
 * judgement no check here can confirm, so the repair clears none, and the
 * caller reports every one that stood before it or whose words came back.
 *
 * The repaired draft is returned only when every replacement passed
 * `applyReplacements`, the documents still fit their pages, and the verify
 * step gave a verdict on every claim line whose text, citations or evidence
 * changed, and no more errors are left than before. Otherwise `first` is
 * returned as it was, with its verdicts and its faults. A replacement for a
 * line at fault that the second verify fails keeps its error: there is no
 * second repair.
 *
 * A shortened line is polish and never costs the run anything. Only a line
 * with no number or qualifier to lose is sent (`mayShorten`), so what it kept
 * never has to be judged. It must be shorter and cite exactly what its
 * original cited, so the facts the draft cites stay the same; if the second
 * verify fails it, the original goes back, which has its verdict from the
 * first verify under the same label, text and citations.
 */
export async function repairOnce(ctx: RepairContext, first: Rendering, verdicts: Verdicts, checkIssues: Issue[]): Promise<RepairOutcome> {
  const unchanged = (notes: string[] = [], issues: Issue[] = []): RepairOutcome => ({ ok: true, rendering: first, notes, issues });
  if (ctx.settings.maxLines === 0) return unchanged();

  const claimLines = (draft: Draft): DraftLineView[] => {
    const printed = ctx.printed(draft);
    return listClaimLines(printed, ctx.pack, ctx.skillEvidence(printed));
  };
  const replaceable = (draft: Draft): ReplaceableLine[] => listReplaceableLines(ctx.printed(draft), ctx.pack);

  const faults: LineFault[] = [...checkIssues, ...verdictIssues(verdicts, claimLines(first.draft))]
    .filter((issue) => issue.severity === "error")
    .map((issue) => ({ where: issue.where, report: `[${issue.code}] ${issue.message}` }));
  const firstLines = replaceable(first.draft);
  const orphans = new Map([
    ...(first.cvLayout.ok ? orphanLines(firstLines, "cv.", first.cvLayout.inspection.orphans) : []),
    ...(first.letterLayout?.ok ? orphanLines(firstLines, "letter.", first.letterLayout.inspection.orphans) : []),
  ]);
  const lines = selectRepairLines(firstLines, faults, orphans, ctx.settings, ctx.mayShorten);
  if (lines.length === 0) return unchanged();
  /** The lines with nothing wrong, sent only to be shortened. */
  const sound = new Map(lines.filter((line) => line.faults.length === 0).map((line) => [line.where, line]));

  const labels = lines.map((line) => line.where);
  const answered = await ctx.run(
    "repair",
    buildRepairPrompt({ jobDescription: ctx.input.jobDescription, research: ctx.input.research, plan: ctx.plan, pack: ctx.pack, lines, nonce: ctx.nonce() }),
    (answer) => parseRepair(answer, labels)
  );
  // Before the answer or its failure is used: either can end in `first`, which a cancelled run must not return.
  if (ctx.cancelled() || (!answered.ok && answered.reason === "aborted")) return { ok: false, step: "repair" };
  if (!answered.ok) {
    return unchanged([], [notCompleted("The repair step did not complete, so the lines at fault were left as they were.")]);
  }

  const replacements = answered.data.filter((replacement) => {
    const original = sound.get(replacement.where);
    return !original || (replacement.text.length < original.text.length && replacement.factIds.join("\n") === original.factIds.join("\n"));
  });
  const applied = applyReplacements(first.draft, replacements, { check: ctx.check, replaceable, acceptable: ctx.acceptable });
  if (applied.replaced.length === 0) return unchanged(["The repair step gave no replacement that passed the checks, so the lines were left as they were."]);

  const notFitting = "The repair was not kept: with its lines the documents could not be built or no longer fit their pages.";
  const rendered = async (draft: Draft): Promise<Rendering | undefined> => {
    const rendering = await ctx.render(draft);
    const fits =
      rendering !== undefined &&
      fitsAsBefore(first.cvLayout, rendering.cvLayout, ctx.maxCvPages) &&
      fitsAsBefore(first.letterLayout, rendering.letterLayout, ctx.maxLetterPages);
    return fits ? rendering : undefined;
  };
  const repaired = await rendered(applied.draft);
  // Read after every await and before its result is used: a cancelled run neither keeps a repair nor falls back to `first`.
  if (ctx.cancelled()) return { ok: false, step: "repair" };
  if (!repaired) return unchanged([notFitting]);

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
    if (ctx.cancelled() || (!verified.ok && verified.reason === "aborted")) return { ok: false, step: "verify" };
    if (!verified.ok) return unchanged([], [notCompleted("The lines the repair step changed could not be verified, so the repair was not kept.")]);
    recordVerdicts(verdicts, repairedLines, new Set(asked), verified.data);
  }

  // A shortened line the verifier did not pass goes back to its original.
  const failed = new Set(verdictIssues(verdicts, repairedLines).map((issue) => issue.where));
  const putBack = new Set(applied.replaced.filter((where) => sound.has(where) && failed.has(where)));
  const mended = applied.replaced.filter((where) => !sound.has(where));
  const shortened = applied.replaced.filter((where) => sound.has(where) && !putBack.has(where));
  let kept = repaired;
  if (putBack.size > 0) {
    if (mended.length + shortened.length === 0) return unchanged();
    const restored = structuredClone(repaired.draft);
    for (const entry of replaceable(restored)) {
      const original = putBack.has(entry.where) ? sound.get(entry.where) : undefined;
      if (!original) continue;
      entry.line.text = original.text;
      entry.line.factIds = [...original.factIds];
    }
    // The lines were taken one at a time, and a longer one may have fitted only in the room a shortened one gave up.
    if (!ctx.acceptable(restored)) return unchanged(["The repair was not kept: with a shortened line put back, the draft no longer kept its limits."]);
    if (ctx.cancelled()) return { ok: false, step: "repair" };
    const again = await rendered(restored);
    if (ctx.cancelled()) return { ok: false, step: "repair" };
    if (!again) return unchanged([notFitting]);
    kept = again;
  }

  const errorsIn = (draft: Draft): Issue[] => [...ctx.check(draft), ...verdictIssues(verdicts, claimLines(draft))].filter((issue) => issue.severity === "error");
  const errorsLeft = errorsIn(kept.draft);
  if (errorsLeft.length > errorsIn(first.draft).length) return unchanged(["The repair was not kept: it left more lines at fault than before."]);

  // Only a line with no error left in the draft that is returned was repaired. One that was rewritten and still fails says so.
  const atFault = new Set(errorsLeft.map((issue) => issue.where));
  const repairedNow = mended.filter((where) => !atFault.has(where));
  const stillAtFault = mended.filter((where) => atFault.has(where));
  const notes = [
    ...(repairedNow.length > 0 ? [`Repaired after the final checks, then checked and verified again: ${repairedNow.join(", ")}.`] : []),
    ...(stillAtFault.length > 0 ? [`Rewritten after the final checks and still at fault: ${stillAtFault.join(", ")}.`] : []),
    ...(shortened.length > 0 ? [`Shortened to lift a single-word last line, then checked and verified again: ${shortened.join(", ")}.`] : []),
  ];
  return { ok: true, rendering: kept, notes, issues: [] };
}
