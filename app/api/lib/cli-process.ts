/**
 * Process control for the `cli` provider: spawn one CLI without a shell, feed
 * it stdin, collect its output and make sure it is gone on timeout or abort.
 */
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";

export interface CliProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  /** Signal that ended the process, when it did not exit by itself. */
  killedBy: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: NodeJS.ErrnoException;
}

export interface CliProcessInput {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: string;
  timeoutMs: number;
  /** Wait between SIGTERM and SIGKILL. */
  killGraceMs: number;
  signal: AbortSignal | undefined;
}

/** Process groups exist on POSIX only; elsewhere only the CLI itself is signalled. */
const HAS_PROCESS_GROUPS = process.platform !== "win32";

/**
 * Spawn without a shell and collect output. On POSIX the CLI leads its own
 * process group, so timeout or abort reaches everything it started: SIGTERM to
 * the group, then SIGKILL after the grace period.
 */
export function runCliProcess(
  input: CliProcessInput
): Promise<CliProcessResult> {
  return new Promise((resolve) => {
    // An already-aborted signal never fires its listener, so check it here.
    if (input.signal?.aborted) {
      resolve({
        stdout: "",
        stderr: "",
        exitCode: null,
        killedBy: null,
        timedOut: false,
        aborted: true,
      });
      return;
    }
    const child = spawn(input.bin, input.args, {
      cwd: input.cwd,
      env: input.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      detached: HAS_PROCESS_GROUPS,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    let aborted = false;
    let terminating = false;
    let killTimer: NodeJS.Timeout | undefined;

    const signalProcessTree = (signal: NodeJS.Signals): void => {
      // No pid means the spawn itself failed.
      if (child.pid === undefined) return;
      if (!HAS_PROCESS_GROUPS) {
        child.kill(signal);
        return;
      }
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The group is already gone (or holds only an unreaped process).
        child.kill(signal);
      }
    };
    const terminate = (): void => {
      if (terminating) return;
      terminating = true;
      signalProcessTree("SIGTERM");
      killTimer = setTimeout(() => {
        signalProcessTree("SIGKILL");
        // A process that left the group can still hold the pipes open.
        child.stdout.destroy();
        child.stderr.destroy();
      }, input.killGraceMs);
    };
    const onAbort = (): void => {
      aborted = true;
      terminate();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, input.timeoutMs);
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (
      exitCode: number | null,
      killedBy: NodeJS.Signals | null,
      spawnError?: NodeJS.ErrnoException
    ): void => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      input.signal?.removeEventListener("abort", onAbort);
      // The CLI has gone; anything of its group that ignored SIGTERM goes now.
      if (terminating) signalProcessTree("SIGKILL");
      resolve({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        exitCode,
        killedBy,
        timedOut,
        aborted,
        spawnError,
      });
    };

    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error: NodeJS.ErrnoException) =>
      finish(null, null, error)
    );
    child.on("close", (exitCode, killedBy) => finish(exitCode, killedBy));
    // A CLI that exits without reading stdin must not crash this process.
    child.stdin.on("error", () => {});
    child.stdin.end(input.stdin);
  });
}

async function isExecutableFile(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK);
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

/**
 * Turn a configured binary into an absolute path, looking a bare name up on
 * `pathValue` the way the OS would. Doing it once per call means two spawns
 * cannot land on two different files when PATH's directories change between
 * them. Returns undefined when a bare name is not found.
 */
export async function resolveCliBinary(
  bin: string,
  pathValue: string | undefined
): Promise<string | undefined> {
  // A name with a directory part is used as given; spawn reports what is wrong.
  if (bin.includes(path.sep)) return path.resolve(bin);
  const directories = (pathValue ?? "").split(path.delimiter).filter(Boolean);
  for (const directory of directories) {
    const candidate = path.resolve(directory, bin);
    if (await isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}
