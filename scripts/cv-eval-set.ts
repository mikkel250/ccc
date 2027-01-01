/**
 * Shared by the CV evaluation scripts: the private eval set and the settings
 * every evaluation run needs.
 *
 * The eval set (default: <CV_PACK_DIR>/eval-set.json) is an array of cases.
 * It is private: it names real companies and points at private JD files.
 */
import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * A refusal raised before any case runs. Its message is fixed text plus, at
 * most, the position of an entry in the set: never a value read from the set,
 * the pack or a path, so a script may print it.
 */
export class EvalSetupError extends Error {}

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

export function argValue(flag: string): string | undefined {
  const at = process.argv.indexOf(flag);
  return at >= 0 ? process.argv[at + 1] : undefined;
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
