/**
 * Baseline for the CV pipeline evaluation: runs today's single-call tailor
 * (runTailorCore) in-process on every JD in a private eval set and writes the
 * artifacts under tmp/eval/ (gitignored), each case with the posting it used. Manual, live-API, not part of npm test.
 *
 * Usage:
 *   npx tsx scripts/cv-eval-baseline.ts [--set <eval-set.json>] [--out <dir>] [--only <id>]
 *
 * The eval set is private (default: <CV_PACK_DIR>/eval-set.json): an array of
 * { id, jd, baselineMode, ... }. Tracing is switched off for the run so no
 * document text leaves the machine except to the model provider.
 *
 * The console shows case ids, status, mode, model, time and token counts
 * only; an error is shown as a fixed word, since its text can hold a private
 * path or private text. A run never writes into a case folder that is already
 * there: use a new --out. --out must be below tmp/eval, and nothing is written outside it:
 * a link at any step of the path down to it (from the working folder, or from
 * the root for a folder elsewhere), at a case folder or at the summary stops
 * the run before the first case, and every file is created new, never through
 * a link. A case that crashes does not stop the others.
 * Ctrl-C (or a kill, or a closed terminal) stops the model call in progress,
 * starts no further case and still writes the summary of the cases that
 * finished.
 */
import { config as loadDotenv } from "dotenv";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  EVAL_ROOT,
  isInsideEvalRoot,
  abortOnStopSignals,
  argValue,
  disableTracing,
  evalFailureLine,
  EvalSetupError,
  makeCaseDir,
  makeRunDir,
  parseEvalSet,
  planRunOutput,
  runCases,
  writeNewFile,
  writeSummary,
  type EvalCase,
} from "./cv-eval-set";

/** The flag that names the run's folder, for a refusal that tells the operator what to change. */
const RUN_FLAG = "--out";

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
  disableTracing();
  const { getCvPackDir } = await import("../app/api/lib/cv-pipeline/pack");

  const packDir = resolve(getCvPackDir());
  const setPath = resolve(argValue("--set") ?? join(packDir, "eval-set.json"));
  const outDir = resolve(argValue("--out") ?? join(EVAL_ROOT, "baseline"));
  const only = argValue("--only");
  if (!isInsideEvalRoot(outDir)) throw new EvalSetupError("the output folder must be inside tmp/eval, which git ignores; use a new --out");

  // Settle where every case writes, and refuse the run, before anything is created or any model is called.
  const cases = parseEvalSet(readFileSync(setPath, "utf8")).filter((c) => !only || c.id === only);
  planRunOutput(outDir, cases, RUN_FLAG);

  process.env.MASTER_CV_JSON = JSON.stringify(
    stripKeys(JSON.parse(readFileSync(join(packDir, "master_cv.json"), "utf8")))
  );

  const { runTailorCore } = await import("../app/api/lib/tailor-pipeline");
  const { tailorCvDeps } = await import("../app/api/lib/tailor-cv-deps");
  const { preloadMasterCv } = await import("../app/api/lib/master-cv");
  const { markdownToDocxBase64 } = await import("../app/api/lib/markdown-docx");
  const { getTailorModel, getTailorReasoningEffort } = await import("../lib/env");

  const master = await preloadMasterCv();
  if (!master.ok) throw new EvalSetupError("the career record could not be loaded for the single-call tailor");

  const stop = abortOnStopSignals();
  makeRunDir(outDir, RUN_FLAG);
  const summary: Record<string, unknown>[] = [];
  const runCase = async (evalCase: EvalCase): Promise<void> => {
    const posting = readFileSync(resolve(evalCase.jd));
    // It throws if the folder appeared since the check above, so two runs never share one.
    const dir = makeCaseDir(outDir, evalCase.id, RUN_FLAG);
    const write = (file: string, data: string | Uint8Array): void => writeNewFile(dir, file, data, RUN_FLAG);
    // The posting file can change before another run, and a comparison of the two must be able to tell.
    write("posting.txt", posting);
    const started = Date.now();
    const result = await runTailorCore(tailorCvDeps, { jobDescription: posting.toString("utf8"), curationMode: evalCase.baselineMode, signal: stop });
    const ms = Date.now() - started;
    if (!result.ok) {
      console.log(`${evalCase.id}: FAILED ${result.status} (${ms} ms)`);
      summary.push({ id: evalCase.id, ok: false, status: result.status, ms });
      return;
    }
    const body = result.body;
    write("cv.docx", Buffer.from(body.cv, "base64"));
    write("curated.json", JSON.stringify(body.curatedJson, null, 2));
    if (body.coverLetter) {
      write("letter.md", body.coverLetter);
      write("letter.docx", Buffer.from(await markdownToDocxBase64(body.coverLetter), "base64"));
    }
    if (body.replyText) write("reply.txt", body.replyText);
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
  };

  // One case at a time, as before. A crash costs that case only: the summary still lists every case that ran.
  await runCases(cases, 1, stop, runCase, (crashed) => {
    // Even an exception name can contain private text.
    console.log(`${crashed.id}: CRASHED`);
    summary.push({ id: crashed.id, ok: false, crashed: true });
  });
  writeSummary(outDir, { configuredModel: getTailorModel(), ...(stop.aborted ? { interrupted: true } : {}), cases: summary }, RUN_FLAG);
  if (stop.aborted) {
    console.log("EVAL_INTERRUPTED");
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(evalFailureLine(error));
  process.exit(1);
});
