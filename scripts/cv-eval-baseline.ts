/**
 * Baseline for the CV pipeline evaluation: runs today's single-call tailor
 * (runTailorCore) in-process on every JD in a private eval set and writes the
 * artifacts under tmp/eval/ (gitignored). Manual, live-API, not part of npm test.
 *
 * Usage:
 *   npx tsx scripts/cv-eval-baseline.ts [--set <eval-set.json>] [--out <dir>] [--only <id>]
 *
 * The eval set is private (default: <CV_PACK_DIR>/eval-set.json): an array of
 * { id, jd, baselineMode, ... }. Tracing is switched off for the run so no
 * document text leaves the machine except to the model provider.
 */
import { config as loadDotenv } from "dotenv";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

interface EvalCase {
  id: string;
  jd: string;
  baselineMode: "strict" | "flexible";
}

function argValue(flag: string): string | undefined {
  const at = process.argv.indexOf(flag);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

function parseEvalSet(raw: string): EvalCase[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("eval set must be an array");
  return parsed.map((entry: unknown, index: number) => {
    if (typeof entry !== "object" || entry === null) {
      throw new Error(`eval set entry ${index} is not an object`);
    }
    const id: unknown = Reflect.get(entry, "id");
    const jd: unknown = Reflect.get(entry, "jd");
    const mode: unknown = Reflect.get(entry, "baselineMode");
    if (typeof id !== "string" || typeof jd !== "string") {
      throw new Error(`eval set entry ${index} needs string id and jd`);
    }
    return { id, jd, baselineMode: mode === "flexible" ? "flexible" : "strict" };
  });
}

/**
 * Today's schema rejects the operator keys newer master files carry
 * (`version`, per-entry `note`). Drop them so the old pipeline can load the
 * same career record the new pipeline reads.
 */
const BASELINE_DROPPED_KEYS = new Set(["version", "note"]);

function stripKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripKeys);
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (!BASELINE_DROPPED_KEYS.has(key)) out[key] = stripKeys(child);
  }
  return out;
}

async function main(): Promise<void> {
  loadDotenv({ quiet: true });
  // No tracing for evaluation runs: private documents stay local.
  for (const key of Object.keys(process.env)) {
    if (/^(LANGFUSE|LANGSMITH|LANGCHAIN)_/.test(key)) delete process.env[key];
  }
  process.env.LANGFUSE_TRACING = "false";

  const packDir = resolve(process.env.CV_PACK_DIR ?? "secrets/cv-pack");
  const setPath = resolve(argValue("--set") ?? join(packDir, "eval-set.json"));
  const outDir = resolve(argValue("--out") ?? "tmp/eval/baseline");
  const only = argValue("--only");
  process.env.MASTER_CV_JSON = JSON.stringify(
    stripKeys(JSON.parse(readFileSync(join(packDir, "master_cv.json"), "utf8")))
  );

  const { runTailorCore } = await import("../app/api/lib/tailor-pipeline");
  const { tailorCvDeps } = await import("../app/api/lib/tailor-cv-deps");
  const { preloadMasterCv } = await import("../app/api/lib/master-cv");
  const { markdownToDocxBase64 } = await import("../app/api/lib/markdown-docx");
  const { getTailorModel, getTailorReasoningEffort } = await import("../lib/env");

  const master = await preloadMasterCv();
  if (!master.ok) throw new Error(master.error);

  const cases = parseEvalSet(readFileSync(setPath, "utf8")).filter(
    (c) => !only || c.id === only
  );
  const summary: Record<string, unknown>[] = [];
  for (const evalCase of cases) {
    const dir = join(outDir, evalCase.id);
    mkdirSync(dir, { recursive: true });
    const started = Date.now();
    const result = await runTailorCore(tailorCvDeps, {
      jobDescription: readFileSync(resolve(evalCase.jd), "utf8"),
      curationMode: evalCase.baselineMode,
    });
    const ms = Date.now() - started;
    if (!result.ok) {
      console.log(`${evalCase.id}: FAILED ${result.status} (${ms} ms)`);
      summary.push({ id: evalCase.id, ok: false, status: result.status, ms });
      continue;
    }
    const body = result.body;
    writeFileSync(join(dir, "cv.docx"), Buffer.from(body.cv, "base64"));
    writeFileSync(join(dir, "curated.json"), JSON.stringify(body.curatedJson, null, 2));
    if (body.coverLetter) {
      writeFileSync(join(dir, "letter.md"), body.coverLetter);
      writeFileSync(
        join(dir, "letter.docx"),
        Buffer.from(await markdownToDocxBase64(body.coverLetter), "base64")
      );
    }
    if (body.replyText) writeFileSync(join(dir, "reply.txt"), body.replyText);
    const row = {
      id: evalCase.id,
      ok: true,
      mode: evalCase.baselineMode,
      model: body.model,
      effort: getTailorReasoningEffort() ?? null,
      ms,
      promptTokens: body.usage.promptTokens,
      completionTokens: body.usage.completionTokens,
      letter: Boolean(body.coverLetter),
      reply: Boolean(body.replyText),
    };
    summary.push(row);
    console.log(
      `${row.id}: ok ${row.mode} ${row.model} ${ms} ms ${row.promptTokens}+${row.completionTokens} tokens`
    );
  }
  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, "summary.json"),
    JSON.stringify({ configuredModel: getTailorModel(), cases: summary }, null, 2)
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "baseline run failed");
  process.exit(1);
});
