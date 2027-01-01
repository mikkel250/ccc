/**
 * Runs an evaluation script as its own process, for tests. The script gets
 * only the environment a test passes, so no provider key of the machine
 * reaches it and no run here can call a real model.
 */
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { untilRecorded } from "./fake-cli";

const tsx = createRequire(resolve("package.json")).resolve("tsx");

const BASE_ENV = { NODE_ENV: "test", TSX_TSCONFIG_PATH: resolve("tsconfig.json") };
const EXIT_DEADLINE_MS = 15_000;

export interface EvalScriptRun {
  script: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export function runEvalScript(run: EvalScriptRun): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ["--import", tsx, resolve(run.script), ...run.args], {
    cwd: run.cwd,
    env: { ...BASE_ENV, ...run.env },
    encoding: "utf8",
    timeout: 20_000,
  });
}

/**
 * Starts the script, waits until the fake CLI (see `fake-cli.ts`, scenario
 * `hang`) is inside a model run, sends `signal` to the script and waits for it
 * to end. Rejects when the script is still running at the deadline.
 */
export async function interruptEvalScript(run: EvalScriptRun, signal: NodeJS.Signals): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, ["--import", tsx, resolve(run.script), ...run.args], {
    cwd: run.cwd,
    env: { ...BASE_ENV, ...run.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const ended = new Promise<number | null>((resolveExit, reject) => {
    const deadline = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`the script was still running ${EXIT_DEADLINE_MS} ms after ${signal}`));
    }, EXIT_DEADLINE_MS);
    child.on("close", (code) => {
      clearTimeout(deadline);
      resolveExit(code);
    });
  });
  try {
    await untilRecorded("ready");
  } catch (error) {
    child.kill("SIGKILL");
    await ended.catch(() => undefined);
    throw new Error(`${error instanceof Error ? error.message : "wait failed"}; the script printed: ${output}`);
  }
  child.kill(signal);
  return { code: await ended, output };
}
