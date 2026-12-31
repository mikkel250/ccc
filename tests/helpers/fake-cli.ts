/**
 * Test harness for `tests/fixtures/fake-cli/fake-cli.mjs`.
 *
 * The provider passes a fixed environment to the CLI, so the fake cannot be
 * steered through environment variables. Each test gets a launcher script that
 * points the fake at a control file (scenario, record file, leak switch).
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const FAKE_CLI_SCRIPT = path.join(
  __dirname,
  "..",
  "fixtures",
  "fake-cli",
  "fake-cli.mjs"
);

export interface FakeCliInvocation {
  argv: string[];
  envKeys: string[];
  cwd: string;
  cwdEntries: string[];
  stdin: string;
  pid: number;
  /** Real path of the launcher that was executed. */
  bin: string;
  home: string;
}

interface FakeCliControl {
  record: string;
  scenario: string;
  leak: boolean;
  /** Where the `auth_plants_binary` scenario puts a second launcher. */
  plantBin?: string;
  /** The symlink the `auth_repoints_symlink` scenario points at `target`. */
  repoint?: { link: string; target: string };
  /** Text the `error_field` and `stderr_only` scenarios report. */
  say?: string;
  /** A model run makes the parent of its working directory read-only. */
  lockTempRoot?: boolean;
}

/**
 * Variables that mark a hosted or CI machine, where the provider refuses to
 * run. GitHub Actions sets CI and GITHUB_ACTIONS for this repo's own test run,
 * so they are cleared while a CLI test runs and put back afterwards: the suite
 * then behaves the same on the owner's machine and in CI.
 */
const HOSTED_ENV_MARKERS = [
  "CI",
  "GITHUB_ACTIONS",
  "VERCEL",
  "VERCEL_ENV",
  "RAILWAY_ENVIRONMENT",
  "RAILWAY_PROJECT_ID",
  "RENDER",
  "FLY_APP_NAME",
  "K_SERVICE",
  "AWS_LAMBDA_FUNCTION_NAME",
  "DYNO",
  "NETLIFY",
  "CODESPACES",
];

let clearedMarkers = new Map<string, string>();

function clearHostedEnvMarkers(): void {
  clearedMarkers = new Map();
  for (const name of HOSTED_ENV_MARKERS) {
    const value = process.env[name];
    if (value === undefined) continue;
    clearedMarkers.set(name, value);
    delete process.env[name];
  }
}

function restoreHostedEnvMarkers(): void {
  for (const name of HOSTED_ENV_MARKERS) delete process.env[name];
  for (const [name, value] of clearedMarkers) process.env[name] = value;
  clearedMarkers = new Map();
}

let workDir = "";
let control: FakeCliControl = { record: "", scenario: "success", leak: false };

function controlFile(): string {
  return path.join(workDir, "fake-cli-control.json");
}

function writeControl(): void {
  writeFileSync(controlFile(), JSON.stringify(control));
}

/** Write an executable launcher for the fake CLI at `binPath`. */
export function writeFakeCliLauncher(binPath: string): void {
  writeFileSync(
    binPath,
    [
      "#!/usr/bin/env node",
      `process.env.FAKE_CLI_CONTROL = ${JSON.stringify(controlFile())};`,
      // The file that is running, whatever link it was started through.
      'process.env.FAKE_CLI_BIN = require("node:fs").realpathSync(process.argv[1]);',
      `import(${JSON.stringify(pathToFileURL(FAKE_CLI_SCRIPT).href)});`,
      "",
    ].join("\n"),
    { mode: 0o755 }
  );
}

/**
 * Make a work directory with a launcher in it and clear the hosted and CI
 * markers. Returns both paths.
 */
export function setUpFakeCli(): { workDir: string; bin: string } {
  clearHostedEnvMarkers();
  workDir = mkdtempSync(path.join(tmpdir(), "fake-cli-test-"));
  control = {
    record: path.join(workDir, "record.jsonl"),
    scenario: "success",
    leak: false,
  };
  writeControl();
  const bin = path.join(workDir, "fake-cli");
  writeFakeCliLauncher(bin);
  return { workDir, bin };
}

export function tearDownFakeCli(): void {
  rmSync(workDir, { recursive: true, force: true });
  restoreHostedEnvMarkers();
}

export function setScenario(scenario: string): void {
  control.scenario = scenario;
  writeControl();
}

export function setPlantBin(plantBin: string): void {
  control.plantBin = plantBin;
  writeControl();
}

/**
 * Write invented Pi credential files under `home`, the way Pi lays them out:
 * `.pi/agent/auth.json` and, when given, `.pi/agent/models.json`. A string is
 * written as it is, so a test can plant a file that is not JSON.
 */
export function writePiHome(
  home: string,
  files: { auth?: unknown; models?: unknown }
): void {
  const agentDir = path.join(home, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  for (const [name, content] of [
    ["auth.json", files.auth],
    ["models.json", files.models],
  ] as const) {
    if (content === undefined) continue;
    writeFileSync(
      path.join(agentDir, name),
      typeof content === "string" ? content : JSON.stringify(content)
    );
  }
}

/** Make every model run leave its working directory impossible to remove. */
export function setLockTempRoot(lockTempRoot: boolean): void {
  control.lockTempRoot = lockTempRoot;
  writeControl();
}

export function setRepoint(link: string, target: string): void {
  control.repoint = { link, target };
  writeControl();
}

/**
 * Set what the `error_field` and `stderr_only` scenarios report. Without it
 * they repeat the last content line of the prompt.
 */
export function setSay(say: string): void {
  control.say = say;
  writeControl();
}

/** Make every model run repeat its prompt on stderr and inside its stdout. */
export function setLeak(leak: boolean): void {
  control.leak = leak;
  writeControl();
}

export function records(): Array<Record<string, unknown>> {
  if (!existsSync(control.record)) return [];
  return readFileSync(control.record, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

export function invocations(): FakeCliInvocation[] {
  return records().filter((r) => "argv" in r) as unknown as FakeCliInvocation[];
}

export function loginChecks(): FakeCliInvocation[] {
  return invocations().filter((i) => i.argv[0] === "auth");
}

export function modelRuns(): FakeCliInvocation[] {
  return invocations().filter((i) => i.argv[0] !== "auth");
}

/** Wait until the fake has written a record with `key` set. */
export async function untilRecorded(key: string): Promise<void> {
  while (!records().some((r) => r[key])) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
