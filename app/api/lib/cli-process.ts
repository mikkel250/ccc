/**
 * Process control for the `cli` provider: spawn one CLI without a shell, feed
 * it stdin, collect its output and make sure it is gone on timeout or abort.
 */
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";

export interface CliProcessResult {
  /** Empty when `overflowed`: output past the limit is dropped, not kept. */
  stdout: string;
  stderr: string;
  /** Bytes received on each stream, counted up to the limit. */
  stdoutBytes: number;
  stderrBytes: number;
  exitCode: number | null;
  /** Signal that ended the process, when it did not exit by itself. */
  killedBy: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  /** stdout and stderr together passed `maxOutputBytes`; the run was killed. */
  overflowed: boolean;
  /** All of `stdin` was written and the pipe closed without an error. */
  stdinDelivered: boolean;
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
  /** Most bytes of stdout and stderr, together, a run may print. */
  maxOutputBytes: number;
  signal: AbortSignal | undefined;
}

/** Process groups exist on POSIX only; elsewhere only the CLI itself is signalled. */
const HAS_PROCESS_GROUPS = process.platform !== "win32";

/**
 * Spawn without a shell and collect output. The promise settles only once the
 * process has gone. On POSIX the CLI leads its own process group, so timeout,
 * abort or too much output reaches everything it started: SIGTERM to the
 * group, then SIGKILL after the grace period.
 */
export function runCliProcess(
  input: CliProcessInput
): Promise<CliProcessResult> {
  return new Promise((resolve) => {
    const notRun = {
      stdout: "",
      stderr: "",
      stdoutBytes: 0,
      stderrBytes: 0,
      exitCode: null,
      killedBy: null,
      timedOut: false,
      overflowed: false,
      stdinDelivered: false,
    };
    // An already-aborted signal never fires its listener, so check it here.
    if (input.signal?.aborted) {
      resolve({ ...notRun, aborted: true });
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
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;
    let overflowed = false;
    let stdinFinished = false;
    let stdinFailed = false;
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
        stdoutBytes,
        stderrBytes,
        exitCode,
        killedBy,
        timedOut,
        aborted,
        overflowed,
        stdinDelivered: stdinFinished && !stdinFailed,
        spawnError,
      });
    };

    /**
     * Keep a chunk unless the run has printed too much. Past the limit the
     * run is killed and what was kept is dropped, so memory stays bounded and
     * no oversized string is ever built.
     */
    const keep = (chunks: Buffer[], chunk: Buffer): void => {
      if (overflowed) return;
      if (stdoutBytes + stderrBytes > input.maxOutputBytes) {
        overflowed = true;
        stdout.length = 0;
        stderr.length = 0;
        terminate();
        return;
      }
      chunks.push(chunk);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (!overflowed) stdoutBytes += chunk.length;
      keep(stdout, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (!overflowed) stderrBytes += chunk.length;
      keep(stderr, chunk);
    });
    child.on("error", (error: NodeJS.ErrnoException) =>
      finish(null, null, error)
    );
    child.on("close", (exitCode, killedBy) => finish(exitCode, killedBy));
    // A CLI that stops reading stdin (EPIPE) must not crash this process, but
    // whatever it then prints was not produced from the whole prompt.
    child.stdin.on("error", () => {
      stdinFailed = true;
    });
    child.stdin.on("finish", () => {
      stdinFinished = true;
    });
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
