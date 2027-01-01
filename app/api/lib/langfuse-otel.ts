/**
 * Lazy Langfuse OpenTelemetry bootstrap (Node.js API routes only).
 * Started once when LANGFUSE_TRACING=true and keys are set.
 */

import { getEnvNumber } from "../../../lib/env";
import { knownErrorClass } from "./errors";

type FlushableSpanProcessor = {
  forceFlush: () => Promise<void>;
};

let otelStarted = false;
let otelStarting: Promise<void> | null = null;
let spanProcessor: FlushableSpanProcessor | null = null;
let otelInitAttempts = 0;

/**
 * `redactFailureText`: set for a call that carries private text. A failure is
 * then logged as a class name from the fixed list, not as the error itself.
 */
export async function ensureLangfuseOtel(redactFailureText = false): Promise<void> {
  if (otelStarted) return;

  if (process.env.LANGFUSE_TRACING !== "true") return;

  if (
    !process.env.LANGFUSE_PUBLIC_KEY?.trim() ||
    !process.env.LANGFUSE_SECRET_KEY?.trim()
  ) {
    return;
  }

  if (otelStarting) {
    await otelStarting;
    return;
  }

  otelStarting = (async () => {
    otelInitAttempts += 1;
    try {
      const { NodeSDK } = await import("@opentelemetry/sdk-node");
      const { LangfuseSpanProcessor } = await import("@langfuse/otel");

      const processor = new LangfuseSpanProcessor({
        // Next.js API routes are short-lived — batched export often never flushes
        exportMode: "immediate",
        baseUrl: process.env.LANGFUSE_BASE_URL,
        publicKey: process.env.LANGFUSE_PUBLIC_KEY,
        secretKey: process.env.LANGFUSE_SECRET_KEY,
      });
      spanProcessor = processor;

      const sdk = new NodeSDK({
        spanProcessors: [processor],
      });

      sdk.start();
      otelStarted = true;
      console.log("Langfuse OTEL started (lazy, immediate export)");
    } catch (error) {
      console.warn("Langfuse OTEL failed to start:", redactFailureText ? knownErrorClass(error) : error);
    } finally {
      otelStarting = null;
    }
  })();

  await otelStarting;
}

export const DEFAULT_LANGFUSE_FLUSH_TIMEOUT_MS = 5000;

export function getLangfuseFlushTimeoutMs(): number {
  return Math.max(
    1,
    Math.floor(getEnvNumber("LANGFUSE_FLUSH_TIMEOUT_MS", DEFAULT_LANGFUSE_FLUSH_TIMEOUT_MS))
  );
}

function flushWithTimeout(processor: FlushableSpanProcessor, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Langfuse flush timed out after ${timeoutMs}ms`)),
      timeoutMs
    );
    processor
      .forceFlush()
      .then(() => {
        clearTimeout(timer);
        resolve();
      })
      .catch((error: unknown) => {
        clearTimeout(timer);
        reject(error);
      });
  });
}

/** Test-only: attach a span processor without bootstrapping OTEL. */
export function setLangfuseSpanProcessorForTests(
  processor: FlushableSpanProcessor | null
): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error(
      "setLangfuseSpanProcessorForTests is only available in the test environment"
    );
  }
  spanProcessor = processor;
}

/** Test-only: reset lazy OTEL state between tests. */
export function resetLangfuseOtelForTests(): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error(
      "resetLangfuseOtelForTests is only available in the test environment"
    );
  }
  otelStarted = false;
  otelStarting = null;
  spanProcessor = null;
  otelInitAttempts = 0;
}

/** Test-only: how many times OTEL bootstrap was attempted since the last reset. */
export function getLangfuseOtelInitAttemptsForTests(): number {
  if (process.env.NODE_ENV !== "test") {
    throw new Error(
      "getLangfuseOtelInitAttemptsForTests is only available in the test environment"
    );
  }
  return otelInitAttempts;
}

/**
 * Flush pending spans so they appear in Langfuse before the request ends.
 * `redactFailureText`: as for `ensureLangfuseOtel`.
 */
export async function flushLangfuseTraces(redactFailureText = false): Promise<void> {
  if (!spanProcessor) return;

  const timeoutMs = getLangfuseFlushTimeoutMs();

  try {
    await flushWithTimeout(spanProcessor, timeoutMs);
  } catch (error) {
    console.warn("Langfuse flush failed or timed out:", redactFailureText ? knownErrorClass(error) : error);
  }
}
