/**
 * Runs the CV pipeline in-process on every JD in the private eval set and
 * writes the documents and the run record under tmp/eval/<name>/ (gitignored).
 * Manual, live-model, not part of npm test.
 *
 * Usage:
 *   npx tsx scripts/cv-eval-pipeline.ts --name <run> [--set <eval-set.json>] [--only <id>[,<id>]] [--parallel <n>]
 *
 * Models come from the CV_PIPELINE_*_MODELS variables (see .env.example).
 * The console shows ids, status, issue codes, models, time and token counts
 * only. Issue messages, reviewer notes and documents go to files, never to
 * the console. Tracing is switched off for the run.
 */
import { config as loadDotenv } from "dotenv";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { argValue, disableTracing, parseEvalSet, type EvalCase } from "./cv-eval-set";

async function main(): Promise<void> {
  loadDotenv({ quiet: true });
  disableTracing();

  const name = argValue("--name");
  if (!name || !/^[A-Za-z0-9_.-]+$/.test(name)) throw new Error("--name <run> is required (letters, digits, dot, dash, underscore)");
  const packDir = resolve(process.env.CV_PACK_DIR ?? "secrets/cv-pack");
  const setPath = resolve(argValue("--set") ?? join(packDir, "eval-set.json"));
  const outDir = resolve("tmp/eval", name);
  const only = new Set((argValue("--only") ?? "").split(",").filter(Boolean));
  const parallel = Math.max(1, Number(argValue("--parallel") ?? "1") || 1);

  const { createLivePipelineDeps } = await import("../app/api/lib/cv-pipeline/live");
  const { runCvPipeline } = await import("../app/api/lib/cv-pipeline/pipeline");

  const deps = await createLivePipelineDeps({ packDir });
  const cases = parseEvalSet(readFileSync(setPath, "utf8")).filter((c) => only.size === 0 || only.has(c.id));
  mkdirSync(outDir, { recursive: true });
  const models = Object.fromEntries(Object.entries(deps.config.steps).map(([step, s]) => [step, { models: s.models, effort: s.effort ?? null }]));
  const summary: Record<string, unknown>[] = [];

  const runCase = async (evalCase: EvalCase): Promise<void> => {
    const dir = join(outDir, evalCase.id);
    mkdirSync(dir, { recursive: true });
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
    });
    const ms = Date.now() - started;
    writeFileSync(join(dir, "steps.json"), JSON.stringify(result.steps, null, 2));
    if (!result.ok) {
      // `error` is fixed text from the pipeline.
      console.log(`${evalCase.id}: FAILED ${result.status} ${result.error} (${ms} ms)`);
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
    console.log(
      `${row.id}: ${row.status} kind=${row.roleKind} cv=${row.pages.cv}p letter=${row.pages.letter}p errors=[${row.errors.join(" ")}] warnings=${row.warnings} ` +
        `${Math.round(ms / 1000)}s ${row.promptTokens}+${row.completionTokens} tokens $${row.estCostUsd.toFixed(2)}`
    );
  };

  const queue = [...cases];
  await Promise.all(
    Array.from({ length: Math.min(parallel, queue.length) }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        try {
          await runCase(next);
        } catch (error) {
          // An unexpected throw may carry private text: record its type only.
          console.log(`${next.id}: CRASHED ${error instanceof Error ? error.name : "unknown"}`);
          summary.push({ id: next.id, ok: false, crashed: true });
          writeFileSync(join(outDir, next.id, "crash.txt"), error instanceof Error ? `${error.stack ?? error.message}` : String(error));
        }
      }
    })
  );
  writeFileSync(join(outDir, "summary.json"), JSON.stringify({ models, cases: summary }, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "cv-eval-pipeline failed");
  process.exit(1);
});
