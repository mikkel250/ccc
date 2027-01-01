/**
 * Runs the CV pipeline in-process on every JD in the private eval set and
 * writes the documents and the run record under tmp/eval/<name>/ (gitignored).
 * Manual, live-model, not part of npm test.
 *
 * Usage:
 *   npx tsx scripts/cv-eval-pipeline.ts --name <run> [--set <eval-set.json>] [--only <id>[,<id>]] [--parallel <n>]
 *
 * Ctrl-C (or a kill, or a closed terminal) stops the model call in progress,
 * starts no further case and still writes the summary of the cases that
 * finished. A case that withholds an example the pack does not have stops the
 * run before the first model call.
 *
 * Models come from the CV_PIPELINE_*_MODELS variables (see .env.example).
 * The console shows ids, status, issue codes, models, time and token counts
 * only. Issue messages, reviewer notes and documents go to files, never to
 * the console. Tracing is switched off for the run.
 *
 * A run never writes into a folder that is already there: the run name and
 * every case id must each be one safe folder name, and if any case of the run
 * already has a folder the run stops before the first case starts. Use a new
 * --name for a new run.
 */
import { config as loadDotenv } from "dotenv";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  abortOnStopSignals,
  argValue,
  caseConsoleLine,
  caseOutputDir,
  disableTracing,
  evalFailureLine,
  EvalSetupError,
  isSafePathComponent,
  parseEvalSet,
  pathTaken,
  positiveIntegerArg,
  refuseUnknownExamples,
  runCases,
  type EvalCase,
} from "./cv-eval-set";

async function main(): Promise<void> {
  loadDotenv({ quiet: true });
  disableTracing();
  const { getCvPackDir } = await import("../app/api/lib/cv-pipeline/pack");

  const name = argValue("--name");
  if (!name || !isSafePathComponent(name)) {
    throw new EvalSetupError("--name <run> is required: start with a letter or digit, then letters, digits, dot, dash or underscore");
  }
  const packDir = resolve(getCvPackDir());
  const setPath = resolve(argValue("--set") ?? join(packDir, "eval-set.json"));
  const outDir = resolve("tmp/eval", name);
  const only = new Set((argValue("--only") ?? "").split(",").filter(Boolean));
  const parallel = positiveIntegerArg("--parallel", 1);

  // Settle where every case writes, and refuse the run, before anything is created or any model is called.
  const cases = parseEvalSet(readFileSync(setPath, "utf8")).filter((c) => only.size === 0 || only.has(c.id));
  const dirOf = new Map(cases.map((evalCase) => [evalCase.id, caseOutputDir(outDir, evalCase.id)]));
  if ([...dirOf.values()].some(pathTaken)) throw new EvalSetupError("a case of this run already has an output folder; use a new --name");

  const { createLivePipelineDeps } = await import("../app/api/lib/cv-pipeline/live");
  const { runCvPipeline } = await import("../app/api/lib/cv-pipeline/pipeline");

  const deps = await createLivePipelineDeps({ packDir });
  refuseUnknownExamples(cases, deps.pack.examples.map((example) => example.name));
  const stop = abortOnStopSignals();
  mkdirSync(outDir, { recursive: true });
  const models = Object.fromEntries(Object.entries(deps.config.steps).map(([step, s]) => [step, { models: s.models, effort: s.effort ?? null }]));
  const summary: Record<string, unknown>[] = [];

  /** Folders this run made. Only these are written to. */
  const made = new Set<string>();
  const runCase = async (evalCase: EvalCase): Promise<void> => {
    const dir = caseOutputDir(outDir, evalCase.id);
    // Not recursive: it throws if the folder appeared since the check above, so two runs never share one.
    mkdirSync(dir);
    made.add(dir);
    const started = Date.now();
    const result = await runCvPipeline(deps, {
      jobDescription: readFileSync(resolve(evalCase.jd), "utf8"),
      company: evalCase.company,
      role: evalCase.role,
      roleKind: evalCase.roleKind,
      excludeExamples: evalCase.excludeExamples,
      wantLetter: true,
      wantReply: false,
      wantPdf: true,
      signal: stop,
    });
    const ms = Date.now() - started;
    writeFileSync(join(dir, "steps.json"), JSON.stringify(result.steps, null, 2));
    if (!result.ok) {
      console.log(`${evalCase.id}: FAILED ${result.status} (${ms} ms)`);
      summary.push({ id: evalCase.id, ok: false, status: result.status, error: result.error, ms });
      return;
    }
    const save = (file: string, base64: string | undefined): void => {
      if (base64) writeFileSync(join(dir, file), Buffer.from(base64, "base64"));
    };
    save("cv.docx", result.cv.docxBase64);
    save("cv.pdf", result.cv.pdfBase64);
    save("letter.docx", result.letter?.docxBase64);
    save("letter.pdf", result.letter?.pdfBase64);
    if (result.letterText) writeFileSync(join(dir, "letter.txt"), result.letterText);
    writeFileSync(join(dir, "curated.json"), JSON.stringify(result.curatedJson, null, 2));
    writeFileSync(
      join(dir, "result.json"),
      JSON.stringify(
        {
          status: result.status,
          roleKind: result.roleKind,
          exampleUsed: result.exampleUsed,
          issues: result.issues,
          gaps: result.gaps,
          reviewerNotes: result.reviewerNotes,
          pages: { cv: result.cv.pages ?? null, letter: result.letter?.pages ?? null },
          totals: result.totals,
        },
        null,
        2
      )
    );
    const row = {
      id: evalCase.id,
      ok: true,
      status: result.status,
      roleKind: result.roleKind,
      exampleUsed: result.exampleUsed,
      errors: result.issues.filter((issue) => issue.severity === "error").map((issue) => `${issue.code}@${issue.where}`),
      warnings: result.issues.filter((issue) => issue.severity !== "error").length,
      pages: { cv: result.cv.pages ?? null, letter: result.letter?.pages ?? null },
      wallMs: ms,
      calls: result.steps.map((step) => `${step.step}:${step.model}:${step.outcome}`),
      ...result.totals,
    };
    summary.push(row);
    console.log(caseConsoleLine(row));
  };

  await runCases(cases, parallel, stop, runCase, (crashed) => {
    // Even an exception name can contain private text.
    console.log(`${crashed.id}: CRASHED`);
    summary.push({ id: crashed.id, ok: false, crashed: true });
    const dir = dirOf.get(crashed.id);
    if (dir !== undefined && made.has(dir)) writeFileSync(join(dir, "crash.txt"), "CRASHED\n");
  });
  // An interrupted run keeps what it finished: the summary lists those cases and says it was cut short.
  writeFileSync(join(outDir, "summary.json"), JSON.stringify({ models, ...(stop.aborted ? { interrupted: true } : {}), cases: summary }, null, 2));
  if (stop.aborted) {
    console.log("EVAL_INTERRUPTED");
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(evalFailureLine(error));
  process.exit(1);
});
