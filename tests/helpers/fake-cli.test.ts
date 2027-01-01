import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { waitUntil } from "./fake-cli";

describe("waitUntil", () => {
  it("returns once the condition holds", async () => {
    let calls = 0;
    await waitUntil(() => (calls += 1) >= 3, "the third look", 2_000);
    assert.equal(calls, 3);
  });

  it("fails at its deadline instead of waiting for ever, and says what it waited for", async () => {
    const started = Date.now();
    await assert.rejects(waitUntil(() => false, "a record that never comes", 100), /Timed out after 100 ms waiting for a record that never comes/);
    assert.ok(Date.now() - started < 2_000);
  });
});
