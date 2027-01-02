/**
 * Shared by the CV evaluation scripts: the private eval set and the settings
 * every evaluation run needs.
 *
 * The eval set (default: <CV_PACK_DIR>/eval-set.json) is an array of cases.
 * It is private: it names real companies and points at private JD files.
 */
import { lstatSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";

/**
 * A refusal raised before any case runs. Its message is fixed text plus, at
 * most, a flag's name, the position of an entry in the set or a case id (one
 * safe folder name, which the console shows for every case anyway): never any
 * other value read from the set, the pack or a path, so a script may print it.
 */
export class EvalSetupError extends Error {}

/** What a script prints when it stops: a refusal's own text, else a fixed word. Any other error may hold a private path or private text. */
export function evalFailureLine(error: unknown): string {
  return error instanceof EvalSetupError ? `EVAL_FAILED: ${error.message}` : "EVAL_FAILED";
}

const SAFE_PATH_COMPONENT = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** Whether `value` can name one folder: starts with a letter or digit, then letters, digits, dot, dash, underscore. Rules out `.`, `..` and any separator. */
export function isSafePathComponent(value: string): boolean {
  return SAFE_PATH_COMPONENT.test(value);
}

/**
 * The folder one case writes to: directly under the run's folder. Throws when
 * the id would resolve anywhere else, whatever let it through before.
 */
export function caseOutputDir(runDir: string, id: string): string {
  const dir = resolve(runDir, id);
  const inside = relative(runDir, dir);
  if (!isSafePathComponent(id) || inside === "" || isAbsolute(inside) || inside.includes(sep) || inside.startsWith("..")) {
    throw new EvalSetupError("a case id does not name a folder inside the run's folder");
  }
  return dir;
}

export interface EvalCase {
  /** One safe path component, unique in the set whatever the letter case: it names the case's output folder. */
  id: string;
  /** Path to the job description, relative to the working directory. */
  jd: string;
  /** Curation mode for today's single-call tailor. */
  baselineMode: "strict" | "flexible";
  company?: string;
  role?: string;
  /** Force a role kind instead of letting the planner choose. */
  roleKind?: string;
  /** Example names withheld from the writer: a case never sees its own finished application. */
  excludeExamples: string[];
}

/** Whether anything is at `path`: a folder, a file or a link, even a link to nothing. */
export function pathTaken(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where a run writes. The invariant the functions below keep: nothing is
 * written outside the real run folder. No step of the path down to it, and
 * none down to a case folder, is a link, and every file is created new, so a
 * link planted at a file's name is refused instead of followed.
 */

/** The name of a run's summary file, directly in the run's folder. */
export const SUMMARY_FILE = "summary.json";

/** The repository this module is in, whatever folder a script is started in. */
const REPOSITORY_ROOT = resolve(__dirname, "..");

/**
 * The folders from the repository down to `dir`, outermost first, the
 * repository itself left out. For a `dir` outside the repository, every folder
 * from the root of its drive down.
 */
function stepsDownTo(dir: string): string[] {
  const target = resolve(dir);
  const inside = relative(REPOSITORY_ROOT, target);
  const anchor = inside !== "" && !inside.startsWith("..") && !isAbsolute(inside) ? REPOSITORY_ROOT : parse(target).root;
  const steps: string[] = [];
  let at = anchor;
  for (const part of relative(anchor, target).split(sep).filter(Boolean)) {
    at = join(at, part);
    steps.push(at);
  }
  return steps;
}

/**
 * The one folder runs write to: tmp/eval of the repository. `.gitignore`
 * ignores it there only, and what a run writes is private.
 */
export const EVAL_ROOT = join(REPOSITORY_ROOT, "tmp", "eval");

/** True when `dir` is a folder below `EVAL_ROOT` (not that folder itself). */
export function isInsideEvalRoot(dir: string): boolean {
  const inside = relative(EVAL_ROOT, resolve(dir));
  return inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

/**
 * Throws when a step of the path down to `dir` is there and is anything but a
 * real folder: a link (even to a folder, even to nothing) or a file. A step
 * that is not there yet passes, as do the steps below it. Creates nothing.
 */
export function refuseLinkedOutputPath(dir: string, flag: string): void {
  for (const step of stepsDownTo(dir)) {
    if (!pathTaken(step)) return;
    if (!lstatSync(step).isDirectory()) throw new EvalSetupError(`the output path passes through a link or a file; use a new ${flag}`);
  }
}

/**
 * Settles where every case of a run writes, and refuses the run, before
 * anything is created or any model is called: a link on the way to the run's
 * folder, a case folder that is already there, or a summary that is a link.
 * Gives each case's folder by its id. `flag` is the flag that names the run.
 */
export function planRunOutput(runDir: string, cases: readonly EvalCase[], flag: string): Map<string, string> {
  refuseLinkedOutputPath(runDir, flag);
  const dirOf = new Map(cases.map((evalCase) => [evalCase.id, caseOutputDir(runDir, evalCase.id)]));
  if ([...dirOf.values()].some(pathTaken)) throw new EvalSetupError(`a case of this run already has an output folder; use a new ${flag}`);
  const summary = join(runDir, SUMMARY_FILE);
  // An earlier run of the same name may have left a summary: a plain file is replaced at the end, anything else is refused.
  if (pathTaken(summary) && !lstatSync(summary).isFile()) throw new EvalSetupError(`the run's summary is a link or a folder; use a new ${flag}`);
  return dirOf;
}

/** Creates the run's folder one step at a time, so no step is made through a link, and checks the whole path again. */
export function makeRunDir(runDir: string, flag: string): void {
  for (const step of stepsDownTo(runDir)) {
    // Not recursive: a step that is a link is refused below, not written through.
    if (!pathTaken(step)) mkdirSync(step);
    refuseLinkedOutputPath(step, flag);
  }
}

/**
 * Creates the folder of one case and gives its path. It throws when anything
 * is already at that name, a link included, so two runs never share a folder.
 */
export function makeCaseDir(runDir: string, id: string, flag: string): string {
  const dir = caseOutputDir(runDir, id);
  refuseLinkedOutputPath(runDir, flag);
  mkdirSync(dir);
  return dir;
}

/**
 * Writes `data` to a new file `name` directly in `dir`. It throws when a step
 * of the path to `dir` has become a link, and when anything is already at the
 * file's name: an exclusive create does not follow a link, even one to nothing.
 */
export function writeNewFile(dir: string, name: string, data: string | Uint8Array, flag: string): void {
  if (!isSafePathComponent(name)) throw new EvalSetupError("an output file's name is not one safe file name");
  refuseLinkedOutputPath(dir, flag);
  writeFileSync(join(dir, name), data, { flag: "wx" });
}

/** Writes the run's summary, in place of one an earlier run of the same name left. */
export function writeSummary(runDir: string, summary: unknown, flag: string): void {
  refuseLinkedOutputPath(runDir, flag);
  // Removes the entry itself: a link that appeared since the run was planned is dropped, not followed.
  if (pathTaken(join(runDir, SUMMARY_FILE))) unlinkSync(join(runDir, SUMMARY_FILE));
  writeNewFile(runDir, SUMMARY_FILE, JSON.stringify(summary, null, 2), flag);
}

/**
 * The value after `flag`, or nothing when the flag is absent. A flag that is
 * there without a value (last on the line, or followed by another flag) throws:
 * read as absent, a bare `--only` would run every case.
 */
export function argValue(flag: string, argv: readonly string[] = process.argv): string | undefined {
  const at = argv.indexOf(flag);
  if (at < 0) return undefined;
  const value = argv[at + 1];
  if (value === undefined || value.startsWith("--")) throw new EvalSetupError(`${flag} needs a value`);
  return value;
}

const POSITIVE_INTEGER = /^[1-9][0-9]*$/;

/** The count after `flag`, or `fallback` when the flag is absent. Anything but a whole number of 1 or more throws. */
export function positiveIntegerArg(flag: string, fallback: number, argv: readonly string[] = process.argv): number {
  const raw = argValue(flag, argv);
  if (raw === undefined) return fallback;
  const count = POSITIVE_INTEGER.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(count)) throw new EvalSetupError(`${flag} must be a whole number, 1 or more`);
  return count;
}

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * A signal that aborts when the script is told to stop (Ctrl-C, kill, a closed
 * terminal). A model run through a local CLI is its own process group, so it
 * does not get Ctrl-C itself and would keep running after the script died:
 * the abort is what stops it. A second stop signal ends the script at once.
 */
export function abortOnStopSignals(): AbortSignal {
  const controller = new AbortController();
  for (const name of STOP_SIGNALS) process.once(name, () => controller.abort());
  return controller.signal;
}

/**
 * Runs the cases, at most `parallel` at a time. Once `signal` aborts, no
 * further case is taken. A case that throws goes to `onCrash` and the rest
 * still run; the error is not passed on, since even its name can hold private
 * text.
 */
export async function runCases(
  cases: readonly EvalCase[],
  parallel: number,
  signal: AbortSignal,
  runCase: (evalCase: EvalCase) => Promise<void>,
  onCrash: (evalCase: EvalCase) => void = () => {}
): Promise<void> {
  const queue = [...cases];
  await Promise.all(
    Array.from({ length: Math.min(parallel, queue.length) }, async () => {
      for (let next = signal.aborted ? undefined : queue.shift(); next; next = signal.aborted ? undefined : queue.shift()) {
        try {
          await runCase(next);
        } catch {
          onCrash(next);
        }
      }
    })
  );
}

/**
 * Throws when a case withholds an example the pack did not load: a misspelt
 * name would withhold nothing, and the case would be shown the finished
 * application it is judged against. Names compare without letter case, as the
 * pipeline compares them.
 */
export function refuseUnknownExamples(cases: readonly EvalCase[], loadedExamples: readonly string[]): void {
  const loaded = new Set(loadedExamples.map((name) => name.toLowerCase()));
  for (const evalCase of cases) {
    if (evalCase.excludeExamples.some((name) => !loaded.has(name.toLowerCase()))) {
      throw new EvalSetupError(`case ${evalCase.id}: excludeExamples names an example the pack does not have`);
    }
  }
}

function optionalString(entry: object, key: string): string | undefined {
  const value: unknown = Reflect.get(entry, key);
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/**
 * Example names a case withholds. Left out: none. Otherwise it must be a list
 * of names, each trimmed. Anything else throws: a list read as empty would
 * quietly show the writer the very application the case is judged against.
 */
function withheldExamples(entry: object, index: number): string[] {
  const raw: unknown = Reflect.get(entry, "excludeExamples");
  if (raw === undefined) return [];
  const refuse = (): never => {
    throw new EvalSetupError(`eval set entry ${index}: excludeExamples must be a list of example names`);
  };
  if (!Array.isArray(raw)) return refuse();
  return raw.map((name: unknown) => (typeof name === "string" && name.trim() !== "" ? name.trim() : refuse()));
}

/** Reads the eval set. Every refusal is an `EvalSetupError` that names an entry by position only. */
export function parseEvalSet(raw: string): EvalCase[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new EvalSetupError("eval set must be an array");
  const firstUse = new Map<string, number>();
  return parsed.map((entry: unknown, index: number) => {
    if (typeof entry !== "object" || entry === null) {
      throw new EvalSetupError(`eval set entry ${index} is not an object`);
    }
    const id = optionalString(entry, "id");
    const jd = optionalString(entry, "jd");
    if (id === undefined || jd === undefined) {
      throw new EvalSetupError(`eval set entry ${index} needs string id and jd`);
    }
    if (!isSafePathComponent(id)) {
      throw new EvalSetupError(`eval set entry ${index}: id must start with a letter or digit and hold only letters, digits, dot, dash and underscore`);
    }
    // Compared without case: on a file system that ignores case the two would share a folder.
    const earlier = firstUse.get(id.toLowerCase());
    if (earlier !== undefined) throw new EvalSetupError(`eval set entries ${earlier} and ${index} have the same id`);
    firstUse.set(id.toLowerCase(), index);
    const excludeExamples = withheldExamples(entry, index);
    const company = optionalString(entry, "company");
    const role = optionalString(entry, "role");
    const roleKind = optionalString(entry, "roleKind");
    return {
      id,
      jd,
      baselineMode: Reflect.get(entry, "baselineMode") === "flexible" ? "flexible" : "strict",
      ...(company ? { company } : {}),
      ...(role ? { role } : {}),
      ...(roleKind ? { roleKind } : {}),
      excludeExamples,
    };
  });
}

/** What the console shows for one finished case. */
export interface CaseConsoleRow {
  id: string;
  status: string;
  roleKind: string;
  /** `code@where` of each error; both parts are built by code. */
  errors: string[];
  warnings: number;
  pages: { cv: number | null; letter: number | null };
  wallMs: number;
  promptTokens: number;
  completionTokens: number;
  estCostUsd: number;
}

/**
 * The console line for a finished case: its id, status, issue codes, page
 * counts, time and token counts. Nothing else of the result is shown; the
 * example used, like the documents and the issue messages, goes to files only.
 */
export function caseConsoleLine(row: CaseConsoleRow): string {
  return (
    `${row.id}: ${row.status} kind=${row.roleKind} cv=${row.pages.cv}p letter=${row.pages.letter}p errors=[${row.errors.join(" ")}] warnings=${row.warnings} ` +
    `${Math.round(row.wallMs / 1000)}s ${row.promptTokens}+${row.completionTokens} tokens $${row.estCostUsd.toFixed(2)}`
  );
}

/** No tracing for evaluation runs: private documents stay local. */
export function disableTracing(): void {
  for (const key of Object.keys(process.env)) {
    if (/^(LANGFUSE|LANGSMITH|LANGCHAIN)_/.test(key)) delete process.env[key];
  }
  process.env.LANGFUSE_TRACING = "false";
}
