/**
 * Test harness for `tests/fixtures/fake-cli/fake-cli.mjs`.
 *
 * The provider passes a fixed environment to the CLI, so the fake cannot be
 * steered through environment variables. Each test gets a launcher script that
 * points the fake at a control file (scenario, record file, leak switch).
 */
import {
  existsSync,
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

/** Make a work directory with a launcher in it. Returns both paths. */
export function setUpFakeCli(): { workDir: string; bin: string } {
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
}

export function setScenario(scenario: string): void {
  control.scenario = scenario;
  writeControl();
}

export function setPlantBin(plantBin: string): void {
  control.plantBin = plantBin;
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
