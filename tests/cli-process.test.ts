import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  descendantsIn,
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
    treeSnapshotTimeoutMs: 2_000,
    processListBin: "/bin/ps",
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

describe("runCliProcess process tree", () => {
  /**
   * A node process that starts a helper which ignores SIGTERM, writes the
   * helper's pid to `pidFile` once the helper is up, and then hangs.
   */
  function parentOfHelper(pidFile: string, detached: boolean): string[] {
    const helper =
      "process.on('SIGTERM', () => {}); console.log('up'); setTimeout(() => {}, 20000)";
    return [
      "-e",
      `const { spawn } = require("node:child_process");
       const helper = spawn(process.execPath, ["-e", ${JSON.stringify(helper)}], {
         stdio: ["ignore", "pipe", "ignore"],
         detached: ${detached},
       });
       helper.stdout.once("data", () =>
         require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(helper.pid))
       );
       setInterval(() => {}, 1000);`,
    ];
  }

  async function untilExists(file: string): Promise<void> {
    while (!existsSync(file)) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /** A killed helper stays visible until init reaps it; wait a bounded moment. */
  async function assertDead(pid: number): Promise<void> {
    const giveUpAt = Date.now() + 2_000;
    while (isAlive(pid) && Date.now() < giveUpAt) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(isAlive(pid), false, `helper ${pid} is still running`);
  }

  for (const detached of [false, true]) {
    const where = detached ? "its own process group" : "the CLI's process group";

    it(`kills a helper in ${where} when the caller aborts`, { timeout: 10_000 }, async () => {
      const pidFile = path.join(workDir, "helper-pid");
      const controller = new AbortController();
      const pending = run(process.execPath, {
        args: parentOfHelper(pidFile, detached),
        signal: controller.signal,
      });
      await untilExists(pidFile);
      controller.abort();
      const result = await pending;
      assert.equal(result.aborted, true);
      await assertDead(pidIn(pidFile));
    });
  }

  /**
   * A node process that hangs, and on SIGTERM starts a detached helper which
   * ignores SIGTERM, writes the helper's pid to `pidFile` and stays alive, or
   * exits by itself `exitAfterMs` later when that is given.
   */
  function startsHelperOnSigterm(pidFile: string, exitAfterMs?: number): string[] {
    const helper = "process.on('SIGTERM', () => {}); setTimeout(() => {}, 20000)";
    return [
      "-e",
      `const { spawn } = require("node:child_process");
       process.on("SIGTERM", () => {
         const helper = spawn(process.execPath, ["-e", ${JSON.stringify(helper)}], {
           stdio: "ignore",
           detached: true,
         });
         helper.unref();
         require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(helper.pid));
         ${exitAfterMs === undefined ? "" : `setTimeout(() => process.exit(0), ${exitAfterMs});`}
       });
       setInterval(() => {}, 1000);`,
    ];
  }

  it("kills a detached helper that the CLI started from its SIGTERM handler before staying alive", { timeout: 10_000 }, async () => {
    const pidFile = path.join(workDir, "helper-pid");
    const result = await run(process.execPath, {
      args: startsHelperOnSigterm(pidFile),
      timeoutMs: 600,
      killGraceMs: 400,
    });
    assert.equal(result.timedOut, true);
    assert.equal(result.killedBy, "SIGKILL", "the CLI outlived the grace period");
    // Not below the CLI at the first listing; only a second one finds it.
    await assertDead(pidIn(pidFile));
  });

  it("settles only after the second listing has returned and its kill was sent", { timeout: 10_000 }, async () => {
    const pidFile = path.join(workDir, "helper-pid");
    const finished = path.join(workDir, "listings-finished");
    // Lists at once but returns late, so the CLI, which exits by itself soon
    // after the grace period, is gone before the second listing has returned.
    const listing = script(
      "listing",
      `/bin/ps "$@"\nsleep 0.4\necho done >> ${finished}`
    );
    const result = await run(process.execPath, {
      args: startsHelperOnSigterm(pidFile, 550),
      timeoutMs: 600,
      killGraceMs: 400,
      processListBin: listing,
    });
    assert.equal(result.timedOut, true);
    assert.equal(result.exitCode, 0, "the CLI exited by itself during the second listing");
    assert.equal(
      readFileSync(finished, "utf8").trim().split("\n").length,
      2,
      "settled before the second listing had returned"
    );
    await assertDead(pidIn(pidFile));
  });

  it("kills a helper in its own process group at the timeout, after the CLI has already gone", { timeout: 10_000 }, async () => {
    const pidFile = path.join(workDir, "helper-pid");
    // The parent exits on SIGTERM at once, long before the grace period ends.
    const result = await run(process.execPath, {
      args: parentOfHelper(pidFile, true),
      timeoutMs: 1_500,
      killGraceMs: 5_000,
    });
    assert.equal(result.timedOut, true);
    assert.equal(result.killedBy, "SIGTERM");
    await assertDead(pidIn(pidFile));
  });
});

describe("runCliProcess process listing", () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
  });

  it("does not run a ps that comes earlier on the server's PATH", { timeout: 10_000 }, async () => {
    const planted = path.join(workDir, "planted");
    const marker = path.join(workDir, "planted-ps-ran");
    mkdirSync(planted);
    writeFileSync(
      path.join(planted, "ps"),
      `#!/bin/sh\necho ran > ${marker}\nexec /bin/ps "$@"\n`,
      { mode: 0o755 }
    );
    process.env.PATH = [planted, process.env.PATH].join(path.delimiter);

    const result = await run(script("sleeps", "exec sleep 30"), { timeoutMs: 300 });

    assert.equal(result.timedOut, true);
    assert.equal(existsSync(marker), false, "the planted ps was run");
  });

  it("gives the listing a fixed environment, never the server's", { timeout: 10_000 }, async () => {
    const dump = path.join(workDir, "listing-env");
    const listing = script("listing", `env > ${dump}\nexec /bin/ps "$@"`);
    process.env.PRIVATE_API_KEY = "secret-value";
    process.env.LC_ALL = "tr_TR.UTF-8";

    const result = await run(script("sleeps", "exec sleep 30"), {
      timeoutMs: 300,
      processListBin: listing,
    });

    assert.equal(result.timedOut, true);
    const seen = new Map(
      readFileSync(dump, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line): [string, string] => {
          const at = line.indexOf("=");
          return [line.slice(0, at), line.slice(at + 1)];
        })
    );
    assert.equal(seen.get("PATH"), "/usr/bin:/bin");
    assert.equal(seen.get("LC_ALL"), "C");
    // What /bin/sh and macOS add to every process by themselves.
    const addedBySystem = new Set(["PWD", "SHLVL", "_", "OLDPWD", "__CF_USER_TEXT_ENCODING"]);
    assert.deepEqual(
      [...seen.keys()].filter((key) => !addedBySystem.has(key)).sort(),
      ["LC_ALL", "PATH"]
    );
  });

  it("still kills a helper in its own process group through the given listing binary", { timeout: 10_000 }, async () => {
    const pidFile = path.join(workDir, "helper-pid");
    const helper =
      "process.on('SIGTERM', () => {}); console.log('up'); setTimeout(() => {}, 20000)";
    const controller = new AbortController();
    const pending = run(process.execPath, {
      args: [
        "-e",
        `const { spawn } = require("node:child_process");
         const helper = spawn(process.execPath, ["-e", ${JSON.stringify(helper)}], {
           stdio: ["ignore", "pipe", "ignore"],
           detached: true,
         });
         helper.stdout.once("data", () =>
           require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(helper.pid))
         );
         setInterval(() => {}, 1000);`,
      ],
      processListBin: script("listing", 'exec /bin/ps "$@"'),
      signal: controller.signal,
    });
    while (!existsSync(pidFile)) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    controller.abort();
    assert.equal((await pending).aborted, true);
    const giveUpAt = Date.now() + 2_000;
    while (isAlive(pidIn(pidFile)) && Date.now() < giveUpAt) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(isAlive(pidIn(pidFile)), false);
  });
});

describe("descendantsIn", () => {
  const LISTING = [
    "    1     0",
    "  100     1",
    "  200   100",
    "  201   100",
    "  300   200",
    "  400   300",
    "  900     1",
    "  901   900",
    "",
    "garbage line",
    "  950",
  ].join("\n");

  it("lists children, grandchildren and deeper, and nothing else", () => {
    assert.deepEqual(
      descendantsIn(LISTING, 100).sort((a, b) => a - b),
      [200, 201, 300, 400]
    );
    assert.deepEqual(descendantsIn(LISTING, 300), [400]);
  });

  it("is empty for a process with no children or one that is not listed", () => {
    assert.deepEqual(descendantsIn(LISTING, 400), []);
    assert.deepEqual(descendantsIn(LISTING, 12345), []);
    assert.deepEqual(descendantsIn("", 100), []);
  });

  it("ends on a listing in which two processes name each other as parent", () => {
    assert.deepEqual(
      descendantsIn("10 20\n20 10\n30 20", 10).sort((a, b) => a - b),
      [20, 30]
    );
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
      realpathSync(path.join(third, "tool"))
    );
  });

  it("returns undefined for a bare name that is nowhere on PATH", async () => {
    assert.equal(await resolveCliBinary("tool", workDir), undefined);
    assert.equal(await resolveCliBinary("tool", undefined), undefined);
    assert.equal(await resolveCliBinary("tool", ""), undefined);
  });

  it("takes a name with a directory part as given, without looking it up on PATH", async () => {
    const tool = path.join(workDir, "tool");
    writeFileSync(tool, "#!/bin/sh\n", { mode: 0o755 });
    assert.equal(await resolveCliBinary(tool, "/nowhere"), realpathSync(tool));
    assert.equal(
      await resolveCliBinary(
        path.relative(process.cwd(), tool) || tool,
        "/nowhere"
      ),
      realpathSync(tool)
    );
  });

  it("returns the real path behind a symlink, given by path or found on PATH", async () => {
    const real = path.join(workDir, "real");
    const links = path.join(workDir, "links");
    mkdirSync(real);
    mkdirSync(links);
    writeFileSync(path.join(real, "tool-1.2"), "#!/bin/sh\n", { mode: 0o755 });
    symlinkSync(path.join(real, "tool-1.2"), path.join(links, "middle"));
    symlinkSync(path.join(links, "middle"), path.join(links, "tool"));
    const expected = realpathSync(path.join(real, "tool-1.2"));

    assert.equal(await resolveCliBinary(path.join(links, "tool"), "/nowhere"), expected);
    assert.equal(await resolveCliBinary("tool", links), expected);
  });

  it("returns undefined for a path that names nothing", async () => {
    assert.equal(
      await resolveCliBinary(path.join(workDir, "missing"), "/nowhere"),
      undefined
    );
    symlinkSync(path.join(workDir, "missing"), path.join(workDir, "dangling"));
    assert.equal(
      await resolveCliBinary(path.join(workDir, "dangling"), "/nowhere"),
      undefined
    );
  });
});
