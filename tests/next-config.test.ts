import { describe, it } from "node:test";
import assert from "node:assert/strict";
import nextConfig from "../next.config.mjs";

describe("next.config.mjs (Next.js 16)", () => {
  it("defines no webpack hook, so the default Turbopack build runs", () => {
    assert.equal("webpack" in nextConfig, false);
  });

  it("keeps the tracing packages out of the server bundle", () => {
    for (const name of ["@opentelemetry/sdk-node", "@langfuse/otel", "@grpc/grpc-js"]) {
      assert.ok(nextConfig.serverExternalPackages?.includes(name), `${name} must stay external`);
    }
  });

  it("turns off the agent upgrade stop, so an unattended build cannot exit 1 on an advisory", () => {
    assert.equal(nextConfig.experimental?.agentUpgrade, false);
  });
});
