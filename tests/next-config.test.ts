import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Loaded by URL, not by a static import: a static import would bring Next's
 * global types (a read-only `NODE_ENV`) into the test type-check.
 */
async function loadConfig(): Promise<Map<string, unknown>> {
  const file = join(dirname(fileURLToPath(import.meta.url)), "..", "next.config.mjs");
  const loaded: unknown = (await import(pathToFileURL(file).href)).default;
  assert.ok(loaded !== null && typeof loaded === "object", "next.config.mjs must export a config object");
  return new Map(Object.entries(loaded));
}

describe("next.config.mjs (Next.js 16)", () => {
  it("defines no webpack hook, so the default Turbopack build runs", async () => {
    const config = await loadConfig();
    assert.equal(config.has("webpack"), false);
  });

  it("keeps the tracing packages out of the server bundle", async () => {
    const external = (await loadConfig()).get("serverExternalPackages");
    assert.ok(Array.isArray(external));
    for (const name of ["@opentelemetry/sdk-node", "@langfuse/otel", "@grpc/grpc-js"]) {
      assert.ok(external.includes(name), `${name} must stay external`);
    }
  });

  it("turns off the agent upgrade stop, so an unattended build cannot exit 1 on an advisory", async () => {
    const experimental = (await loadConfig()).get("experimental");
    assert.deepEqual(experimental, { agentUpgrade: false });
  });
});
