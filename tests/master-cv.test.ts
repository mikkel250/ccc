import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  readFileSync,
  writeFileSync,
  chmodSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  constants,
  promises as fsPromises,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  loadMasterCv,
  preloadMasterCv,
  requireMasterCv,
  __resetMasterCvCacheForTest,
  type MasterCvLoadResult,
} from "../app/api/lib/master-cv";
import { ServiceError } from "../app/api/lib/errors";

const fixturePath = join(process.cwd(), "tests/fixtures/curated-cv-valid.json");
const validCv = JSON.parse(readFileSync(fixturePath, "utf8")) as unknown;

describe("loadMasterCv", () => {
  const savedJson = process.env.MASTER_CV_JSON;
  const savedPath = process.env.MASTER_CV_PATH;
  let tempDir: string | undefined;

  beforeEach(() => {
    __resetMasterCvCacheForTest();
    delete process.env.MASTER_CV_JSON;
    delete process.env.MASTER_CV_PATH;
  });

  afterEach(() => {
    if (savedJson === undefined) delete process.env.MASTER_CV_JSON;
    else process.env.MASTER_CV_JSON = savedJson;
    if (savedPath === undefined) delete process.env.MASTER_CV_PATH;
    else process.env.MASTER_CV_PATH = savedPath;
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("loads valid MASTER_CV_JSON", () => {
    process.env.MASTER_CV_JSON = JSON.stringify(validCv);
    const result = loadMasterCv();
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.source, "env");
    }
  });

  it("loads from a non-world-readable path", () => {
    tempDir = mkdtempSync(join(tmpdir(), "master-cv-"));
    const path = join(tempDir, "master.json");
    writeFileSync(path, JSON.stringify(validCv), { mode: 0o600 });
    chmodSync(path, 0o600);
    process.env.MASTER_CV_PATH = path;
    const result = loadMasterCv();
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.source, "path");
    }
  });

  it("fails closed for world-readable master path", () => {
    tempDir = mkdtempSync(join(tmpdir(), "master-cv-"));
    const path = join(tempDir, "master.json");
    writeFileSync(path, JSON.stringify(validCv));
    chmodSync(path, 0o644);
    process.env.MASTER_CV_PATH = path;
    const result = loadMasterCv();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /unavailable/i);
    }
  });

  it("fails closed when neither env nor path is set", () => {
    const result = loadMasterCv();
    assert.equal(result.ok, false);
  });

  it("fails closed for invalid MASTER_CV_JSON", () => {
    process.env.MASTER_CV_JSON = "{not-json";
    const result = loadMasterCv();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /invalid/i);
    }
  });

  it("fails closed when MASTER_CV_PATH points at a directory", () => {
    tempDir = mkdtempSync(join(tmpdir(), "master-cv-dir-"));
    process.env.MASTER_CV_PATH = tempDir;
    const result = loadMasterCv();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /unavailable/i);
    }
  });

  it("fails closed when MASTER_CV_PATH is a symlink (O_NOFOLLOW)", () => {
    tempDir = mkdtempSync(join(tmpdir(), "master-cv-symlink-"));
    const target = join(tempDir, "target.json");
    const link = join(tempDir, "link.json");
    writeFileSync(target, JSON.stringify(validCv), { mode: 0o600 });
    chmodSync(target, 0o600);
    symlinkSync(target, link);
    process.env.MASTER_CV_PATH = link;
    const result = loadMasterCv();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /unavailable/i);
    }
  });

  it("fails closed on a FIFO without waiting for a writer (sync and preload)", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "master-cv-fifo-"));
    const path = join(tempDir, "master.json");
    execFileSync("mkfifo", ["-m", "600", path]);

    // A blocking open cannot be interrupted in-process, so each loader runs in a child with a timeout.
    for (const loader of ["loadMasterCv", "preloadMasterCv"]) {
      const probe = spawnSync(
        process.execPath,
        ["--import", "tsx", "tests/fixtures/load-master-cv-probe.ts", loader],
        {
          encoding: "utf8",
          timeout: 15_000,
          env: { ...process.env, MASTER_CV_JSON: "", MASTER_CV_PATH: path },
        }
      );
      const output = `${loader}: ${probe.stdout}${probe.stderr}`;
      assert.equal(probe.error, undefined, output);
      assert.equal(probe.status, 0, output);
      assert.deepEqual(
        JSON.parse(probe.stdout),
        { ok: false, error: "Master CV configuration is unavailable" },
        output
      );
    }
  });

  it("prefers MASTER_CV_JSON over MASTER_CV_PATH", () => {
    process.env.MASTER_CV_JSON = JSON.stringify(validCv);
    process.env.MASTER_CV_PATH = "/nonexistent/master.json";
    const result = loadMasterCv();
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.source, "env");
    }
  });

  it("preloadMasterCv caches for requireMasterCv without further disk reads", async () => {
    process.env.MASTER_CV_JSON = JSON.stringify(validCv);
    const pre = await preloadMasterCv();
    assert.equal(pre.ok, true);
    const data = requireMasterCv();
    assert.equal(typeof data, "object");
  });

  it("preloadMasterCv path branch succeeds for non-world-readable file", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "master-cv-preload-"));
    const path = join(tempDir, "master.json");
    writeFileSync(path, JSON.stringify(validCv), { mode: 0o600 });
    chmodSync(path, 0o600);
    process.env.MASTER_CV_PATH = path;
    delete process.env.MASTER_CV_JSON;

    const pre = await preloadMasterCv();
    assert.equal(pre.ok, true);
    if (pre.ok) {
      assert.equal(pre.source, "path");
    }
    const data = requireMasterCv();
    assert.equal(typeof data, "object");
    assert.deepEqual(data, validCv);
  });

  it("preloadMasterCv rejects symlink paths without following them", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "master-cv-preload-symlink-"));
    const target = join(tempDir, "target.json");
    const link = join(tempDir, "link.json");
    writeFileSync(target, JSON.stringify(validCv), { mode: 0o600 });
    chmodSync(target, 0o600);
    symlinkSync(target, link);
    process.env.MASTER_CV_PATH = link;
    delete process.env.MASTER_CV_JSON;

    const pre = await preloadMasterCv();
    assert.equal(pre.ok, false);
    if (!pre.ok) {
      assert.match(pre.error, /unavailable/i);
    }
    assert.throws(() => requireMasterCv(), ServiceError);
  });

  it("preloadMasterCv path branch rejects world-readable file", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "master-cv-preload-world-"));
    const path = join(tempDir, "master.json");
    writeFileSync(path, JSON.stringify(validCv));
    chmodSync(path, 0o644);
    process.env.MASTER_CV_PATH = path;
    delete process.env.MASTER_CV_JSON;

    const pre = await preloadMasterCv();
    assert.equal(pre.ok, false);
    if (!pre.ok) {
      assert.match(pre.error, /unavailable/i);
    }
    assert.throws(() => requireMasterCv(), ServiceError);
  });

  it("requireMasterCv throws when nothing was preloaded", () => {
    assert.throws(() => requireMasterCv(), ServiceError);
  });

  it("concurrent preloadMasterCv calls share one path read", { timeout: 2000 }, async () => {
    tempDir = mkdtempSync(join(tmpdir(), "master-cv-preload-shared-"));
    const path = join(tempDir, "master.json");
    writeFileSync(path, JSON.stringify(validCv), { mode: 0o600 });
    chmodSync(path, 0o600);
    process.env.MASTER_CV_PATH = path;
    delete process.env.MASTER_CV_JSON;

    const openFlags: Parameters<typeof fsPromises.open>[1][] = [];
    let releaseOpen: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    const realOpen = fsPromises.open.bind(fsPromises);
    mock.method(
      fsPromises,
      "open",
      async (...args: Parameters<typeof fsPromises.open>) => {
        openFlags.push(args[1]);
        await gate;
        return realOpen(...args);
      }
    );

    try {
      const first = preloadMasterCv();
      const second = preloadMasterCv();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(openFlags, [constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK]);
      releaseOpen();
      const [a, b] = await Promise.all([first, second]);
      assert.equal(a.ok, true);
      assert.deepEqual(a, b);
    } finally {
      releaseOpen();
      mock.restoreAll();
    }
  });

  it("preload cache is visible on globalThis for cross-bundle sharing", async () => {
    process.env.MASTER_CV_JSON = JSON.stringify(validCv);
    const pre = await preloadMasterCv();
    assert.equal(pre.ok, true);

    const cacheKey =
      process.env.MASTER_CV_CACHE_KEY?.trim() || "__cccMasterCvCache";
    const replacement: MasterCvLoadResult = {
      ok: true,
      data: { name: "CROSS_BUNDLE_REPLACEMENT" },
      source: "env",
    };
    Reflect.set(globalThis, cacheKey, replacement);

    assert.equal(requireMasterCv(), replacement.data);
  });
});

describe("__resetMasterCvCacheForTest", () => {
  it("throws outside the test environment", () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      assert.throws(
        () => __resetMasterCvCacheForTest(),
        /only available in the test environment/i
      );
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  });
});
