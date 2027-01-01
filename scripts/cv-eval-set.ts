/**
 * Shared by the CV evaluation scripts: the private eval set and the settings
 * every evaluation run needs.
 *
 * The eval set (default: <CV_PACK_DIR>/eval-set.json) is an array of cases.
 * It is private: it names real companies and points at private JD files.
 */
import { lstatSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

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
