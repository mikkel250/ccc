/**
 * Process control for the `cli` provider: spawn one CLI without a shell, feed
 * it stdin, collect its output and make sure it is gone on timeout or abort.
 */
import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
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
  /** A spawned process had no input to receive, or its entire input flushed without error. */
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
  /** Longest the one process listing taken before a kill may run. */
  treeSnapshotTimeoutMs: number;
  /** Absolute path of the `ps` binary that lists processes for a kill. */
  processListBin: string;
  signal: AbortSignal | undefined;
}

/** Lists every process as `<pid> <parent pid>`; the same on macOS and Linux. */
const PROCESS_LIST_ARGS = ["-A", "-o", "pid=,ppid="];

/**
 * All the listing gets. It runs while a kill is under way, from an absolute
 * path, and must neither be picked from the server's PATH nor see the
 * server's variables, API keys among them.
 */
const PROCESS_LIST_ENV: Record<string, string> = {
  PATH: "/usr/bin:/bin",
  LC_ALL: "C",
};

/** Every pid below `rootPid` in a `ps -A -o pid=,ppid=` listing. */
export function descendantsIn(processList: string, rootPid: number): number[] {
  const childrenOf = new Map<number, number[]>();
  for (const line of processList.split("\n")) {
    const [pid, parentPid] = line.trim().split(/\s+/).map(Number);
    if (!Number.isInteger(pid) || !Number.isInteger(parentPid)) continue;
    childrenOf.set(parentPid!, [...(childrenOf.get(parentPid!) ?? []), pid!]);
  }
  const descendants: number[] = [];
  const seen = new Set([rootPid]);
  for (let queue = [rootPid]; queue.length > 0; ) {
    for (const child of childrenOf.get(queue.shift()!) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      descendants.push(child);
      queue.push(child);
    }
  }
  return descendants;
}

/**
 * The processes below `rootPid` right now, from one process listing run
 * without a shell and killed at `timeoutMs`. Empty when the listing fails:
 * the process group is still signalled then.
 */
function snapshotDescendants(
  processListBin: string,
  rootPid: number,
  timeoutMs: number
): Promise<number[]> {
  return new Promise((resolve) => {
    execFile(
      processListBin,
      PROCESS_LIST_ARGS,
      {
        // Next's types require NODE_ENV on ProcessEnv; the listing gets none.
        env: PROCESS_LIST_ENV as NodeJS.ProcessEnv,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
      },
      (error, stdout) => resolve(error ? [] : descendantsIn(stdout, rootPid))
    );
  });
}

/** Process groups exist on POSIX only; elsewhere only the CLI itself is signalled. */
const HAS_PROCESS_GROUPS = process.platform !== "win32";

/**
 * Spawn without a shell and collect output. The promise settles only once the
 * process has gone and everything the kill path started has finished.
 *
 * On timeout, abort or too much output the whole tree is stopped, as far as
 * that can be done without OS support. The CLI leads its own process group
 * (POSIX). Its descendants are listed before any signal, then SIGTERM goes to
 * the group. If the CLI is still alive after the grace period its descendants
 * are listed a second time, which finds what it started since (from its
 * SIGTERM handler, for instance), and SIGKILL goes to the group and to every
 * process in either listing, which also reaches a helper that moved to a
 * process group of its own. If the CLI goes within the grace period, SIGKILL
 * goes at once to the group and to the first listing.
 *
 * This containment is best effort. It holds for the CLIs this provider runs,
 * the owner's own installed ones, started with their tools off, so they have
 * no reason to start helpers. It does not hold against a program that sets
 * out to escape. These survive:
 *
 * - a process that left the CLI's process group and is in neither listing:
 *   one that detached from the tree before the first (a double fork), or one
 *   started after the first by a CLI that was gone before the second;
 * - any process outside the CLI's group when the listing itself fails or runs
 *   out of time, because then only the group can be signalled.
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
    let closed = false;
    let killTimer: NodeJS.Timeout | undefined;
    /** Settles when the descendants have been listed and SIGTERM was sent. */
    let termination: Promise<void> | undefined;
    /** Settles when the second listing has returned and SIGKILL was sent. */
    let escalation: Promise<void> | undefined;
    /** Every process seen below the CLI, in either listing. */
    const descendants = new Set<number>();

    const signalGroup = (signal: NodeJS.Signals): void => {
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
    const killTree = (): void => {
      signalGroup("SIGKILL");
      // Listed at most a grace period and two listings ago, so a pid has had
      // no real chance of being reused by an unrelated process.
      for (const pid of descendants) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    };
    /** Add what is below the CLI right now to `descendants`. */
    const listDescendants = async (rootPid: number): Promise<void> => {
      const pids = await snapshotDescendants(
        input.processListBin,
        rootPid,
        input.treeSnapshotTimeoutMs
      );
      for (const pid of pids) descendants.add(pid);
    };
    const terminate = (): void => {
      const rootPid = child.pid;
      if (terminating || rootPid === undefined) return;
      terminating = true;
      // Listed before any signal: once the CLI dies its children get a new
      // parent and can no longer be traced back to it.
      termination = listDescendants(rootPid).then(() => {
        if (closed) return;
        signalGroup("SIGTERM");
        killTimer = setTimeout(() => {
          // Still alive, so listed again: whatever the CLI started after the
          // first listing is below it now and gone from view once it dies.
          escalation = listDescendants(rootPid).then(() => {
            killTree();
            // Whatever still holds the pipes open must not hold this call open.
            child.stdout.destroy();
            child.stderr.destroy();
          });
        }, input.killGraceMs);
      });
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

    const finish = async (
      exitCode: number | null,
      killedBy: NodeJS.Signals | null,
      spawnError?: NodeJS.ErrnoException
    ): Promise<void> => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      if (termination) {
        // The CLI has gone; whatever it left behind goes now, without waiting
        // out the grace period. A second listing that is under way is waited
        // for, so nothing is killed after this call has settled.
        await termination;
        clearTimeout(killTimer);
        await escalation;
        killTree();
      }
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
        // A fast login probe can exit before the pipe finishes. An empty
        // write has no bytes to lose; a real prompt still requires a clean flush.
        stdinDelivered: !spawnError && (input.stdin.length === 0 || (stdinFinished && !stdinFailed)),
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
    child.on("error", (error: NodeJS.ErrnoException) => {
      void finish(null, null, error);
    });
    child.on("close", (exitCode, killedBy) => {
      void finish(exitCode, killedBy);
    });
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
 * Turn a configured binary into the real, absolute path of one file: a bare
 * name is looked up on `pathValue` the way the OS would, and every symlink on
 * the way is followed here. Done once per call, so the login check and the
 * model run start the same file even when PATH's directories change or a
 * symlink is re-pointed between them. Returns undefined when nothing is found.
 *
 * Replacing the file itself between the two launches needs write access to
 * the owner's own binaries, and is outside what this provider defends against.
 */
export async function resolveCliBinary(
  bin: string,
  pathValue: string | undefined
): Promise<string | undefined> {
  // A name with a directory part is not looked up; spawn reports what is
  // wrong with a file that is there but cannot be run.
  const candidates = bin.includes(path.sep)
    ? [path.resolve(bin)]
    : (pathValue ?? "")
        .split(path.delimiter)
        .filter(Boolean)
        .map((directory) => path.resolve(directory, bin));
  const lookedUp = !bin.includes(path.sep);
  for (const candidate of candidates) {
    if (lookedUp && !(await isExecutableFile(candidate))) continue;
    try {
      return await realpath(candidate);
    } catch {
      // Gone, or a link to nothing: not a binary that can be run.
    }
  }
  return undefined;
}
