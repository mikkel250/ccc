import { describe, it, beforeEach, afterEach, mock } from "node:test";
import type { LangfuseSpanProcessor as LangfuseSpanProcessorType } from "@langfuse/otel";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { startActiveObservation } from "@langfuse/tracing";
import {
  DEFAULT_LANGFUSE_FLUSH_TIMEOUT_MS,
  ensureLangfuseOtel,
  flushLangfuseTraces,
  getLangfuseFlushTimeoutMs,
  getLangfuseOtelInitAttemptsForTests,
  resetLangfuseOtelForTests,
  setLangfuseSpanProcessorForTests,
} from "../app/api/lib/langfuse-otel";

const ORIGINAL_ENV = { ...process.env };
const key = "LANGFUSE_FLUSH_TIMEOUT_MS";

describe("ensureLangfuseOtel", () => {
  const savedTracing = ORIGINAL_ENV.LANGFUSE_TRACING;
  const savedPublic = ORIGINAL_ENV.LANGFUSE_PUBLIC_KEY;
  const savedSecret = ORIGINAL_ENV.LANGFUSE_SECRET_KEY;

  afterEach(() => {
    resetLangfuseOtelForTests();
    if (savedTracing === undefined) delete process.env.LANGFUSE_TRACING;
    else process.env.LANGFUSE_TRACING = savedTracing;
    if (savedPublic === undefined) delete process.env.LANGFUSE_PUBLIC_KEY;
    else process.env.LANGFUSE_PUBLIC_KEY = savedPublic;
    if (savedSecret === undefined) delete process.env.LANGFUSE_SECRET_KEY;
    else process.env.LANGFUSE_SECRET_KEY = savedSecret;
  });

  it("no-ops when LANGFUSE_TRACING is not true", async () => {
    delete process.env.LANGFUSE_TRACING;
    process.env.LANGFUSE_PUBLIC_KEY = "pk-test";
    process.env.LANGFUSE_SECRET_KEY = "sk-test";
    await assert.doesNotReject(() => ensureLangfuseOtel());
  });

  it("no-ops when tracing is enabled but keys are missing", async () => {
    process.env.LANGFUSE_TRACING = "true";
    delete process.env.LANGFUSE_PUBLIC_KEY;
    delete process.env.LANGFUSE_SECRET_KEY;
    await assert.doesNotReject(() => ensureLangfuseOtel());
  });
});

describe("getLangfuseFlushTimeoutMs", () => {
  beforeEach(() => {
    delete process.env[key];
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("defaults to DEFAULT_LANGFUSE_FLUSH_TIMEOUT_MS when unset", () => {
    assert.equal(getLangfuseFlushTimeoutMs(), DEFAULT_LANGFUSE_FLUSH_TIMEOUT_MS);
  });

  it("reads a positive LANGFUSE_FLUSH_TIMEOUT_MS override", () => {
    process.env[key] = "12000";
    assert.equal(getLangfuseFlushTimeoutMs(), 12000);
  });

  it("floors zero and negative values to 1ms", () => {
    process.env[key] = "0";
    assert.equal(getLangfuseFlushTimeoutMs(), 1);
    process.env[key] = "-5";
    assert.equal(getLangfuseFlushTimeoutMs(), 1);
  });
});

describe("LANGFUSE_FLUSH_TIMEOUT_MS catalog", () => {
  it(".env.example documents LANGFUSE_FLUSH_TIMEOUT_MS matching DEFAULT_LANGFUSE_FLUSH_TIMEOUT_MS", () => {
    const content = readFileSync(join(process.cwd(), ".env.example"), "utf8");
    const match = content.match(/^\s*LANGFUSE_FLUSH_TIMEOUT_MS=(\d+)\s*$/m);
    assert.ok(match, "LANGFUSE_FLUSH_TIMEOUT_MS must appear in .env.example");
    assert.equal(Number(match[1]), DEFAULT_LANGFUSE_FLUSH_TIMEOUT_MS);
  });
});

describe("test-only Langfuse OTEL helpers", () => {
  it("setLangfuseSpanProcessorForTests throws outside the test environment", () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      assert.throws(
        () => setLangfuseSpanProcessorForTests(null),
        /only available in the test environment/i
      );
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it("resetLangfuseOtelForTests throws outside the test environment", () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      assert.throws(
        () => resetLangfuseOtelForTests(),
        /only available in the test environment/i
      );
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  });
});

describe("flushLangfuseTraces", () => {
  const savedFlushTimeout = ORIGINAL_ENV.LANGFUSE_FLUSH_TIMEOUT_MS;

  afterEach(() => {
    resetLangfuseOtelForTests();
    mock.restoreAll();
    if (savedFlushTimeout === undefined) delete process.env[key];
    else process.env[key] = savedFlushTimeout;
  });

  function captureWarnings(): { warnings: unknown[][]; restore: () => void } {
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    return {
      warnings,
      restore: () => {
        console.warn = originalWarn;
      },
    };
  }

  function stubProcessor(
    forceFlush: () => Promise<void>
  ): LangfuseSpanProcessorType {
    return { forceFlush } as LangfuseSpanProcessorType;
  }

  it("resolves immediately when Langfuse OTEL was never started", async () => {
    const forceFlush = mock.method(
      LangfuseSpanProcessor.prototype,
      "forceFlush",
      async () => {
        throw new Error("forceFlush must not run when Langfuse OTEL was never started");
      }
    );
    const { warnings, restore } = captureWarnings();
    try {
      const pending = flushLangfuseTraces();
      assert.equal(forceFlush.mock.callCount(), 0);
      await assert.doesNotReject(() => pending);
      assert.equal(forceFlush.mock.callCount(), 0);
      assert.equal(warnings.length, 0);
    } finally {
      restore();
    }
  });

  it(
    "warns and resolves when forceFlush hangs past LANGFUSE_FLUSH_TIMEOUT_MS",
    { timeout: 500 },
    async () => {
      process.env[key] = "1";
      let flushCalls = 0;
      setLangfuseSpanProcessorForTests(
        stubProcessor(async () => {
          flushCalls += 1;
          await new Promise<void>(() => {});
        })
      );
      const { warnings, restore } = captureWarnings();
      try {
        await assert.doesNotReject(() => flushLangfuseTraces());
        assert.equal(flushCalls, 1);
        assert.equal(warnings.length, 1);
        assert.match(String(warnings[0]?.[0]), /Langfuse flush failed or timed out/i);
        const reason = warnings[0]?.[1];
        assert.ok(reason instanceof Error);
        assert.match(reason.message, /timed out after 1ms/i);
      } finally {
        restore();
      }
    }
  );

  it("warns and resolves when forceFlush rejects", async () => {
    process.env[key] = "5000";
    const exportError = new Error("langfuse export rejected");
    let flushCalls = 0;
    setLangfuseSpanProcessorForTests(
      stubProcessor(async () => {
        flushCalls += 1;
        throw exportError;
      })
    );
    const { warnings, restore } = captureWarnings();
    try {
      await assert.doesNotReject(() => flushLangfuseTraces());
      assert.equal(flushCalls, 1);
      assert.equal(warnings.length, 1);
      assert.match(String(warnings[0]?.[0]), /Langfuse flush failed or timed out/i);
      assert.equal(warnings[0]?.[1], exportError);
    } finally {
      restore();
    }
  });
});

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  Object.assign(process.env, ORIGINAL_ENV);
}

describe("ensureLangfuseOtel gating", () => {
  beforeEach(() => {
    resetLangfuseOtelForTests();
    delete process.env.LANGFUSE_TRACING;
    delete process.env.LANGFUSE_PUBLIC_KEY;
    delete process.env.LANGFUSE_SECRET_KEY;
    delete process.env.LANGFUSE_BASE_URL;
  });

  afterEach(() => {
    resetLangfuseOtelForTests();
    restoreEnv();
  });

  it("is a no-op when LANGFUSE_TRACING is unset", async () => {
    process.env.LANGFUSE_PUBLIC_KEY = "pk-test";
    process.env.LANGFUSE_SECRET_KEY = "sk-test";
    await ensureLangfuseOtel();
    await flushLangfuseTraces();
    assert.equal(getLangfuseOtelInitAttemptsForTests(), 0);
  });

  it("is a no-op when LANGFUSE_TRACING is not exactly true", async () => {
    process.env.LANGFUSE_TRACING = "yes";
    process.env.LANGFUSE_PUBLIC_KEY = "pk-test";
    process.env.LANGFUSE_SECRET_KEY = "sk-test";
    await ensureLangfuseOtel();
    await flushLangfuseTraces();
    assert.equal(getLangfuseOtelInitAttemptsForTests(), 0);
  });

  it("is a no-op when keys are missing even if tracing is true", async () => {
    process.env.LANGFUSE_TRACING = "true";
    await ensureLangfuseOtel();
    await flushLangfuseTraces();
    assert.equal(getLangfuseOtelInitAttemptsForTests(), 0);
  });
});

describe("ensureLangfuseOtel start", () => {
  afterEach(() => {
    resetLangfuseOtelForTests();
    restoreEnv();
  });

  it("starts NodeSDK and POSTs a generation to LANGFUSE_BASE_URL", { timeout: 15000 }, async () => {
    const posts: { request: string; body: Buffer }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        posts.push({ request: `${req.method ?? ""} ${req.url ?? ""}`, body: Buffer.concat(chunks) });
        res.statusCode = 200;
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    process.env.LANGFUSE_TRACING = "true";
    process.env.LANGFUSE_PUBLIC_KEY = "pk-test";
    process.env.LANGFUSE_SECRET_KEY = "sk-test";
    process.env.LANGFUSE_BASE_URL = baseUrl;
    // Settings inherited from the shell must not switch the SDK off or drop the span.
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("OTEL_")) delete process.env[key];
    }
    process.env.LANGFUSE_FLUSH_TIMEOUT_MS = "5000";
    resetLangfuseOtelForTests();

    try {
      await ensureLangfuseOtel();
      assert.equal(getLangfuseOtelInitAttemptsForTests(), 1);
      await startActiveObservation(
        "otel-upgrade-probe",
        async (generation) => {
          generation.update({ output: "ok" });
        },
        { asType: "generation" }
      );
      await flushLangfuseTraces();
      const exports = posts.filter((entry) => entry.request === "POST /api/public/otel/v1/traces");
      assert.ok(
        exports.length > 0,
        `expected OTLP export to mock collector, got: ${posts.map((entry) => entry.request).join(" | ") || "(none)"}`
      );
      // The span name is a plain UTF-8 string in both the protobuf and JSON encodings.
      assert.ok(
        exports.some((entry) => entry.body.includes("otel-upgrade-probe")),
        "expected the exported payload to carry the probe generation"
      );
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});
