import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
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
import {
  resolveCliBinary,
  runCliProcess,
  type CliProcessInput,
} from "../app/api/lib/cli-process";

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(path.join(tmpdir(), "cli-process-test-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/** Write an executable shell script and return its path. */
function script(name: string, body: string): string {
  const file = path.join(workDir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

function run(bin: string, overrides: Partial<CliProcessInput> = {}) {
  return runCliProcess({
    bin,
    args: [],
    cwd: workDir,
    env: { PATH: process.env.PATH } as NodeJS.ProcessEnv,
    stdin: "",
    timeoutMs: 8_000,
    killGraceMs: 200,
    maxOutputBytes: 1 << 20,
    signal: undefined,
    ...overrides,
  });
}

/** The pid a script wrote with `echo $$ > file`. */
function pidIn(file: string): number {
  return Number(readFileSync(file, "utf8").trim());
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Far larger than a pipe buffer.
const LARGE_STDIN = "p".repeat(4 << 20);

describe("runCliProcess stdin delivery", () => {
  it("reports delivery when the process read everything", async () => {
    const result = await run(script("reads", "wc -c"), {
      stdin: LARGE_STDIN,
    });
    assert.equal(result.stdinDelivered, true);
    assert.equal(result.exitCode, 0);
    assert.equal(Number(result.stdout.trim()), LARGE_STDIN.length);
  });

  it("reports delivery of an empty stdin", async () => {
    const result = await run(script("quiet", "echo done"));
    assert.equal(result.stdinDelivered, true);
    assert.equal(result.stdout, "done\n");
  });

  it("reports no delivery when the process exits 0 without reading a large stdin", async () => {
    const result = await run(script("ignores", "exec 0<&-\necho done"), {
      stdin: LARGE_STDIN,
    });
    assert.equal(result.stdinDelivered, false);
    // Everything else about the run looks fine.
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "done\n");
  });

  it("reports no delivery and no output for a binary that cannot start", async () => {
    const result = await run(path.join(workDir, "missing"));
    assert.equal(result.spawnError?.code, "ENOENT");
    assert.equal(result.stdinDelivered, false);
  });
});

describe("runCliProcess output limit", () => {
  it("returns output up to the limit and counts its bytes", async () => {
    const result = await run(
      script("prints", "head -c 1000 /dev/zero | tr '\\0' 'o'\nhead -c 24 /dev/zero | tr '\\0' 'e' >&2"),
      { maxOutputBytes: 1024 }
    );
    assert.equal(result.overflowed, false);
    assert.equal(result.stdout, "o".repeat(1000));
    assert.equal(result.stderr, "e".repeat(24));
    assert.deepEqual([result.stdoutBytes, result.stderrBytes], [1000, 24]);
  });

  it("drops the output of a run that printed more than the limit", async () => {
    const result = await run(
      script("prints", "head -c 300000 /dev/zero | tr '\\0' 'o'"),
      { maxOutputBytes: 65_536 }
    );
    assert.equal(result.overflowed, true);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  });

  it("counts stderr towards the same limit", async () => {
    const result = await run(
      script("prints", "echo fine\nhead -c 300000 /dev/zero | tr '\\0' 'e' >&2"),
      { maxOutputBytes: 65_536 }
    );
    assert.equal(result.overflowed, true);
    assert.equal(result.stdout, "");
  });

  it("kills a process that prints without end", { timeout: 10_000 }, async () => {
    const pidFile = path.join(workDir, "pid");
    const startedAt = Date.now();
    const result = await run(
      script("floods", `echo $$ > ${pidFile}\nexec yes`),
      { maxOutputBytes: 65_536 }
    );
    assert.equal(result.overflowed, true);
    assert.equal(result.timedOut, false);
    assert.equal(result.killedBy, "SIGTERM");
    assert.ok(Date.now() - startedAt < 6_000, "not left to the timeout");
    assert.equal(isAlive(pidIn(pidFile)), false);
  });
});

describe("runCliProcess timeout and abort", () => {
  it("does not start a process for a signal that is already aborted", async () => {
    const marker = path.join(workDir, "started");
    const controller = new AbortController();
    controller.abort();
    const result = await run(script("marks", `touch ${marker}`), {
      signal: controller.signal,
    });
    assert.equal(result.aborted, true);
    assert.equal(result.exitCode, null);
    assert.equal(existsSync(marker), false);
  });

  it("sends SIGTERM at the timeout and reports it", { timeout: 10_000 }, async () => {
    const result = await run(script("sleeps", "exec sleep 30"), {
      timeoutMs: 300,
    });
    assert.equal(result.timedOut, true);
    assert.equal(result.killedBy, "SIGTERM");
  });

  it("sends SIGKILL after the grace period to a process that ignores SIGTERM", { timeout: 10_000 }, async () => {
    const pidFile = path.join(workDir, "pid");
    const result = await run(
      script(
        "stubborn",
        `trap '' TERM\necho $$ > ${pidFile}\nwhile :; do sleep 1; done`
      ),
      { timeoutMs: 500 }
    );
    assert.equal(result.timedOut, true);
    assert.equal(result.killedBy, "SIGKILL");
    assert.equal(isAlive(pidIn(pidFile)), false);
  });
});

describe("resolveCliBinary", () => {
  it("finds a bare name in the first PATH directory that has it as an executable file", async () => {
    const first = path.join(workDir, "first");
    const second = path.join(workDir, "second");
    const third = path.join(workDir, "third");
    for (const directory of [first, second, third]) mkdirSync(directory);
    // Not executable, and a directory of that name: neither can be run.
    writeFileSync(path.join(first, "tool"), "plain file");
    mkdirSync(path.join(second, "tool"));
    writeFileSync(path.join(third, "tool"), "#!/bin/sh\n", { mode: 0o755 });

    assert.equal(
      await resolveCliBinary("tool", [first, "", second, third].join(path.delimiter)),
      path.join(third, "tool")
    );
  });

  it("returns undefined for a bare name that is nowhere on PATH", async () => {
    assert.equal(await resolveCliBinary("tool", workDir), undefined);
    assert.equal(await resolveCliBinary("tool", undefined), undefined);
    assert.equal(await resolveCliBinary("tool", ""), undefined);
  });

  it("makes a name with a directory part absolute without looking it up", async () => {
    assert.equal(
      await resolveCliBinary(path.join(workDir, "missing"), "/nowhere"),
      path.join(workDir, "missing")
    );
    assert.equal(
      await resolveCliBinary("./bin/tool", "/nowhere"),
      path.resolve("bin", "tool")
    );
  });
});
