/**
 * Load the canonical Master CV from env (MASTER_CV_JSON preferred, else MASTER_CV_PATH).
 * Fail closed on missing/invalid master; enforce non-world-readable path perms (R1a).
 *
 * Production: `preloadMasterCv()` runs at server startup (async fs) and at
 * `inbox:scan` process start. Request path `requireMasterCv()` serves the
 * preloaded cache only — no sync disk I/O.
 * Tests may call `loadMasterCv()` which can resolve + cache synchronously.
 *
 * Cache lives on `globalThis` so Next.js instrumentation and the route bundle
 * share one instance (each webpack graph would otherwise get its own module scope).
 */
import {
  readFileSync,
  openSync,
  fstatSync,
  closeSync,
  constants,
  promises as fsPromises,
} from "node:fs";
import { getEnvString } from "../../../lib/env";
import { ServiceError } from "./errors";
import { validateCvJson } from "./cv-schema";

export type MasterCvLoadResult =
  | { ok: true; data: unknown; source: "env" | "path" }
  | { ok: false; error: string };

/** globalThis key for the shared preload cache (overridable via env). */
const MASTER_CV_CACHE_KEY =
  getEnvString("MASTER_CV_CACHE_KEY", "__cccMasterCvCache") ?? "__cccMasterCvCache";
const MASTER_CV_INFLIGHT_KEY = `${MASTER_CV_CACHE_KEY}:inflight`;

function getCachedResult(): MasterCvLoadResult | undefined {
  return Reflect.get(globalThis, MASTER_CV_CACHE_KEY) as
    | MasterCvLoadResult
    | undefined;
}

function setCachedResult(result: MasterCvLoadResult | undefined): void {
  if (result === undefined) {
    Reflect.deleteProperty(globalThis, MASTER_CV_CACHE_KEY);
  } else {
    Reflect.set(globalThis, MASTER_CV_CACHE_KEY, result);
  }
}

function getInflight(): Promise<MasterCvLoadResult> | undefined {
  return Reflect.get(globalThis, MASTER_CV_INFLIGHT_KEY) as
    | Promise<MasterCvLoadResult>
    | undefined;
}

function setInflight(pending: Promise<MasterCvLoadResult> | undefined): void {
  if (pending === undefined) {
    Reflect.deleteProperty(globalThis, MASTER_CV_INFLIGHT_KEY);
  } else {
    Reflect.set(globalThis, MASTER_CV_INFLIGHT_KEY, pending);
  }
}

// Use one descriptor to check and read a regular file. Do not follow symlinks
// or wait for a writer if the configured path is a FIFO.
const MASTER_CV_OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function isWorldReadable(mode: number): boolean {
  // Other-read bit (S_IROTH = 0o004)
  return (mode & 0o004) !== 0;
}

function validateParsed(parsed: unknown, source: "env" | "path"): MasterCvLoadResult {
  const validated = validateCvJson(parsed);
  if (!validated.ok) {
    return { ok: false, error: "Master CV configuration is invalid" };
  }
  return { ok: true, data: validated.data, source };
}

function parseAndValidate(raw: string, source: "env" | "path"): MasterCvLoadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "Master CV configuration is invalid" };
  }
  return validateParsed(parsed, source);
}

function loadFromEnvBody(raw: string): MasterCvLoadResult {
  return parseAndValidate(raw, "env");
}

async function loadFromPathAsync(filePath: string): Promise<MasterCvLoadResult> {
  let handle;
  try {
    handle = await fsPromises.open(filePath, MASTER_CV_OPEN_FLAGS);
  } catch {
    return { ok: false, error: "Master CV configuration is unavailable" };
  }

  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) {
      return { ok: false, error: "Master CV configuration is unavailable" };
    }
    if (isWorldReadable(fileStat.mode)) {
      return { ok: false, error: "Master CV configuration is unavailable" };
    }

    const raw = await handle.readFile("utf8");
    return parseAndValidate(raw, "path");
  } catch {
    return { ok: false, error: "Master CV configuration is unavailable" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Sync path load for smoke CLI / unit tests only — not used on the HTTP request path. */
function loadFromPathSync(filePath: string): MasterCvLoadResult {
  let fd: number;
  try {
    fd = openSync(filePath, MASTER_CV_OPEN_FLAGS);
  } catch {
    return { ok: false, error: "Master CV configuration is unavailable" };
  }

  try {
    const fileStat = fstatSync(fd);
    if (!fileStat.isFile()) {
      return { ok: false, error: "Master CV configuration is unavailable" };
    }
    if (isWorldReadable(fileStat.mode)) {
      return { ok: false, error: "Master CV configuration is unavailable" };
    }

    const raw = readFileSync(fd, "utf8");
    return parseAndValidate(raw, "path");
  } catch {
    return { ok: false, error: "Master CV configuration is unavailable" };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Match async cleanup: a close error does not replace the load result.
    }
  }
}

async function resolveMasterCvAsync(): Promise<MasterCvLoadResult> {
  const envBody = getEnvString("MASTER_CV_JSON")?.trim();
  if (envBody) {
    return loadFromEnvBody(envBody);
  }
  const path = getEnvString("MASTER_CV_PATH")?.trim();
  if (path) {
    return loadFromPathAsync(path);
  }
  return { ok: false, error: "Master CV configuration is unavailable" };
}

function resolveMasterCvSync(): MasterCvLoadResult {
  const envBody = getEnvString("MASTER_CV_JSON")?.trim();
  if (envBody) {
    return loadFromEnvBody(envBody);
  }
  const path = getEnvString("MASTER_CV_PATH")?.trim();
  if (path) {
    return loadFromPathSync(path);
  }
  return { ok: false, error: "Master CV configuration is unavailable" };
}

/**
 * Async load at process startup. Must complete before requests are accepted
 * (called from `instrumentation.ts`).
 */
export async function preloadMasterCv(): Promise<MasterCvLoadResult> {
  const existing = getCachedResult();
  if (existing !== undefined) {
    return existing;
  }
  const inflight = getInflight();
  if (inflight) {
    return inflight;
  }
  const pending = resolveMasterCvAsync()
    .then((result) => {
      setCachedResult(result);
      return result;
    })
    .finally(() => {
      setInflight(undefined);
    });
  setInflight(pending);
  return pending;
}

/**
 * Resolve master CV (smoke CLI / tests). Caches on success or failure so
 * subsequent calls do not re-hit the filesystem.
 */
export function loadMasterCv(): MasterCvLoadResult {
  const existing = getCachedResult();
  if (existing !== undefined) {
    return existing;
  }
  const result = resolveMasterCvSync();
  setCachedResult(result);
  return result;
}

/**
 * Serve preloaded master for the HTTP request path. Never performs disk I/O.
 * Throws ServiceError when preload did not succeed (route maps to 503).
 */
export function requireMasterCv(): unknown {
  const cachedResult = getCachedResult();
  if (cachedResult === undefined) {
    throw new ServiceError("Master CV configuration is unavailable");
  }
  if (!cachedResult.ok) {
    throw new ServiceError(cachedResult.error);
  }
  return cachedResult.data;
}

/** Test-only: clear the in-memory master cache so tests can swap env config. */
export function __resetMasterCvCacheForTest(): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error(
      "__resetMasterCvCacheForTest is only available in the test environment"
    );
  }
  setCachedResult(undefined);
  setInflight(undefined);
}
