/**
 * Shared by the CV evaluation scripts: the private eval set and the settings
 * every evaluation run needs.
 *
 * The eval set (default: <CV_PACK_DIR>/eval-set.json) is an array of cases.
 * It is private: it names real companies and points at private JD files.
 */

export interface EvalCase {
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

export function parseEvalSet(raw: string): EvalCase[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("eval set must be an array");
  return parsed.map((entry: unknown, index: number) => {
    if (typeof entry !== "object" || entry === null) {
      throw new Error(`eval set entry ${index} is not an object`);
    }
    const id = optionalString(entry, "id");
    const jd = optionalString(entry, "jd");
    if (id === undefined || jd === undefined) {
      throw new Error(`eval set entry ${index} needs string id and jd`);
    }
    const exclude: unknown = Reflect.get(entry, "excludeExamples");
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
      excludeExamples: Array.isArray(exclude) ? exclude.filter((name): name is string => typeof name === "string") : [],
    };
  });
}

/** No tracing for evaluation runs: private documents stay local. */
export function disableTracing(): void {
  for (const key of Object.keys(process.env)) {
    if (/^(LANGFUSE|LANGSMITH|LANGCHAIN)_/.test(key)) delete process.env[key];
  }
  process.env.LANGFUSE_TRACING = "false";
}
