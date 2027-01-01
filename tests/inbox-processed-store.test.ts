import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  __injectInboxKvForTest,
  __inboxRedisScriptsForTest,
  claimInboxMessage,
  extractUnprocessedInboxMessage,
  claimInboxThread,
  inboxClaimKey,
  inboxProcessedKey,
  INBOX_CLAIM_TOKEN_REQUIRED_ERROR,
  INBOX_REDIS_TIMEOUT_ERROR,
  INBOX_REDIS_UNAVAILABLE_ERROR,
  inboxThreadClaimKey,
  isInboxProcessed,
  markInboxProcessed,
  parseInboxMessageId,
  releaseInboxClaim,
  releaseInboxThreadClaim,
  renewInboxClaim,
  renewInboxThreadClaim,
  type InboxKv,
} from "../app/api/lib/inbox-processed-store";

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

function plainMessage(text: string): unknown {
  return {
    payload: {
      mimeType: "text/plain",
      body: { data: b64(text) },
    },
  };
}

function createMemoryKv(): InboxKv & {
  store: Map<string, string>;
  expiresAt: Map<string, number>;
} {
  const store = new Map<string, string>();
  const expiresAt = new Map<string, number>();
  function purge(key: string): void {
    const exp = expiresAt.get(key);
    if (exp !== undefined && exp <= Date.now()) {
      store.delete(key);
      expiresAt.delete(key);
    }
  }
  return {
    store,
    expiresAt,
    get: async (key) => {
      purge(key);
      return store.get(key) ?? null;
    },
    set: async (key, value, opts) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      purge(key);
      if (opts?.nx && store.has(key)) {
        return null;
      }
      store.set(key, value);
      if (opts?.ex !== undefined) {
        expiresAt.set(key, Date.now() + opts.ex * 1000);
      } else {
        expiresAt.delete(key);
      }
      return "OK";
    },
    deleteIfValue: async (key, value) => {
      purge(key);
      if (store.get(key) !== value) {
        return false;
      }
      store.delete(key);
      expiresAt.delete(key);
      return true;
    },
    expireIfOwned: async (key, value, ttlSeconds) => {
      purge(key);
      if (store.get(key) !== value) {
        return false;
      }
      expiresAt.set(key, Date.now() + ttlSeconds * 1000);
      return true;
    },
    markProcessedIfOwned: async (claimKey, processedKey, token, ttlSeconds) => {
      purge(claimKey);
      purge(processedKey);
      const current = store.get(claimKey);
      if (current !== token) {
        return false;
      }
      store.set(processedKey, "1");
      if (ttlSeconds > 0) {
        expiresAt.set(processedKey, Date.now() + ttlSeconds * 1000);
      } else {
        expiresAt.delete(processedKey);
      }
      store.delete(claimKey);
      expiresAt.delete(claimKey);
      return true;
    },
  };
}

const ID = "msg123abc";
const THREAD_ID = "thread-1";

describe("__inboxRedisScriptsForTest", () => {
  it("throws outside the test environment", () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      assert.throws(
        () => __inboxRedisScriptsForTest(),
        /only available in the test environment/i
      );
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  });
});

describe("__injectInboxKvForTest", () => {
  it("throws outside the test environment", () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      assert.throws(
        () => __injectInboxKvForTest(null),
        /only available in the test environment/i
      );
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  });
});

describe("parseInboxMessageId", () => {
  it("rejects empty, whitespace, and delimiter characters", () => {
    assert.equal(parseInboxMessageId("").ok, false);
    assert.equal(parseInboxMessageId("a:b").ok, false);
    assert.equal(parseInboxMessageId("a b").ok, false);
  });

  it("accepts a Gmail-shaped id", () => {
    const result = parseInboxMessageId(ID);
    assert.equal(result.ok, true);
  });

  it("rejects ids longer than the configured max length", () => {
    withMessageIdMaxChars(8, () => {
      assert.equal(parseInboxMessageId("1".repeat(8)).ok, true);
      const result = parseInboxMessageId("1".repeat(9));
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.match(result.error, /max length/);
      }
    });
  });

  it("applies an explicit maxChars argument at the boundary", () => {
    assert.equal(parseInboxMessageId("12345", 5).ok, true);
    const result = parseInboxMessageId("123456", 5);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /max length/);
    }
  });

  it("caps an explicit maxChars at the configured limit", () => {
    withMessageIdMaxChars(8, () => {
      assert.equal(parseInboxMessageId("1".repeat(8), 10_000).ok, true);
      const result = parseInboxMessageId("1".repeat(9), 10_000);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.match(result.error, /max length/);
      }
    });
  });

  it("falls back to the configured max when maxChars is not a positive integer", () => {
    withMessageIdMaxChars(8, () => {
      const within = "1".repeat(8);
      const over = "1".repeat(9);
      const invalid = [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        -1,
        0,
        1.5,
      ];
      for (const maxChars of invalid) {
        assert.equal(parseInboxMessageId(within, maxChars).ok, true, String(maxChars));
        const result = parseInboxMessageId(over, maxChars);
        assert.equal(result.ok, false, String(maxChars));
        if (!result.ok) {
          assert.match(result.error, /max length/);
        }
      }
    });
  });
});

function withMessageIdMaxChars(maxChars: number, run: () => void): void {
  const key = "INBOX_MESSAGE_ID_MAX_CHARS";
  const previous = process.env[key];
  process.env[key] = String(maxChars);
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

describe("inbox processed store", () => {
  let memory: ReturnType<typeof createMemoryKv>;

  beforeEach(() => {
    process.env.NODE_ENV = "test";
    memory = createMemoryKv();
    __injectInboxKvForTest(memory);
  });

  afterEach(() => {
    __injectInboxKvForTest(null);
  });

  it("lets only one concurrent claim win", async () => {
    const [a, b] = await Promise.all([
      claimInboxMessage(ID),
      claimInboxMessage(ID),
    ]);
    assert.equal(a.ok && b.ok, true);
    if (a.ok && b.ok) {
      const outcomes = [a.outcome, b.outcome].sort();
      assert.deepEqual(outcomes, ["lost", "won"]);
    }
    assert.equal(memory.store.has(inboxClaimKey(ID)), true);
    assert.equal(memory.store.has(inboxProcessedKey(ID)), false);
  });

  it("skips extract after the processed mark", async () => {
    const claimed = await claimInboxMessage(ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won claim");
    }
    const marked = await markInboxProcessed(ID, claimed.token);
    assert.equal(marked.ok, true);
    const result = await extractUnprocessedInboxMessage(ID, plainMessage("JD"));
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.status, "skipped-processed");
    }
  });

  it("extracts after a claim that never became processed (crash recovery)", async () => {
    const first = await extractUnprocessedInboxMessage(
      ID,
      plainMessage("Need a GM")
    );
    assert.equal(first.ok, true);
    if (first.ok) {
      assert.equal(first.status, "extracted");
      if (first.status === "extracted") {
        assert.equal(first.jobDescription, "Need a GM");
        assert.equal(typeof first.claimToken, "string");
        assert.equal(memory.store.get(inboxClaimKey(ID)), first.claimToken);
      }
    }
    assert.equal(memory.store.has(inboxProcessedKey(ID)), false);
    memory.store.delete(inboxClaimKey(ID));
    const recovered = await extractUnprocessedInboxMessage(
      ID,
      plainMessage("Need a GM")
    );
    assert.equal(recovered.ok, true);
    if (recovered.ok) {
      assert.equal(recovered.status, "extracted");
    }
  });

  it("does not write Redis for an invalid messageId", async () => {
    const result = await extractUnprocessedInboxMessage("bad:id", plainMessage("JD"));
    assert.equal(result.ok, false);
    assert.equal(memory.store.size, 0);
  });

  it("releases the claim when extraction fails so a retry can win", async () => {
    const empty = { payload: { mimeType: "multipart/mixed", parts: [] } };
    const failed = await extractUnprocessedInboxMessage(ID, empty);
    assert.equal(failed.ok, false);
    assert.equal(memory.store.has(inboxClaimKey(ID)), false);

    const retry = await extractUnprocessedInboxMessage(ID, plainMessage("Need a GM"));
    assert.equal(retry.ok, true);
    if (retry.ok) {
      assert.equal(retry.status, "extracted");
    }
  });

  it("returns the extract error when claim release throws", async () => {
    const empty = { payload: { mimeType: "multipart/mixed", parts: [] } };
    memory.deleteIfValue = async () => {
      throw new Error("Inbox Redis timed out");
    };
    const failed = await extractUnprocessedInboxMessage(ID, empty);
    assert.deepEqual(failed, {
      ok: false,
      error: "Gmail message had no usable text body",
    });
    assert.equal(memory.store.has(inboxClaimKey(ID)), true);
  });

  it("logs and returns the extract error when claim release does not delete", async () => {
    const empty = { payload: { mimeType: "multipart/mixed", parts: [] } };
    memory.deleteIfValue = async () => false;
    const errors: unknown[][] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      const failed = await extractUnprocessedInboxMessage(ID, empty);
      assert.deepEqual(failed, {
        ok: false,
        error: "Gmail message had no usable text body",
      });
    } finally {
      console.error = orig;
    }
    assert.equal(memory.store.has(inboxClaimKey(ID)), true);
    assert.ok(
      errors.some((args) =>
        args.some((arg) => typeof arg === "string" && arg.includes(ID))
      )
    );
  });

  it("returns processed when a mark lands before the claim SET commits", async () => {
    const origSet = memory.set.bind(memory);
    memory.set = async (key, value, opts) => {
      if (key === inboxClaimKey(ID)) {
        await origSet(inboxProcessedKey(ID), "1");
      }
      return origSet(key, value, opts);
    };
    const result = await claimInboxMessage(ID);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.outcome, "processed");
    }
    assert.equal(memory.store.has(inboxClaimKey(ID)), false);
    assert.equal(memory.store.has(inboxProcessedKey(ID)), true);
  });

  it("returns timeout instead of lost when SET times out and the claim key is still empty", async () => {
    const origSet = memory.set.bind(memory);
    memory.set = async (key, value, opts) => {
      if (key === inboxClaimKey(ID)) {
        throw new Error("Inbox Redis timed out");
      }
      return origSet(key, value, opts);
    };
    const result = await claimInboxMessage(ID);
    assert.deepEqual(result, { ok: false, error: "Inbox Redis timed out" });
    assert.equal(memory.store.has(inboxClaimKey(ID)), false);
  });

  it("treats a timed-out SET that still committed as a won claim", async () => {
    const origSet = memory.set.bind(memory);
    let firstClaimSet = true;
    memory.set = async (key, value, opts) => {
      const result = await origSet(key, value, opts);
      if (firstClaimSet && key === inboxClaimKey(ID)) {
        firstClaimSet = false;
        throw new Error("Inbox Redis timed out");
      }
      return result;
    };
    const result = await claimInboxMessage(ID);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.outcome, "won");
    }
    const claimValue = memory.store.get(inboxClaimKey(ID));
    assert.equal(typeof claimValue, "string");
    assert.notEqual(claimValue, "1");
  });

  it("returns lost when ownership changes during the processed recheck", async () => {
    const origGet = memory.get.bind(memory);
    memory.get = async (key) => {
      if (
        key === inboxProcessedKey(ID) &&
        memory.store.has(inboxClaimKey(ID))
      ) {
        memory.store.set(inboxClaimKey(ID), "replacement-token");
      }
      return origGet(key);
    };

    const result = await claimInboxMessage(ID);

    assert.deepEqual(result, { ok: true, outcome: "lost" });
    assert.equal(memory.store.get(inboxClaimKey(ID)), "replacement-token");
  });

  it("returns a Redis error when marking processed times out", async () => {
    const claimed = await claimInboxMessage(ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won claim");
    }
    memory.markProcessedIfOwned = async () => {
      throw new Error("Inbox Redis timed out");
    };
    const marked = await markInboxProcessed(ID, claimed.token);
    assert.deepEqual(marked, { ok: false, error: "Inbox Redis timed out" });
    assert.equal(memory.store.has(inboxProcessedKey(ID)), false);
    assert.equal(memory.store.get(inboxClaimKey(ID)), claimed.token);
  });

  it("does not delete a replacement claim when a processed mark wins", async () => {
    const origGet = memory.get.bind(memory);
    memory.get = async (key) => {
      if (
        key === inboxProcessedKey(ID) &&
        memory.store.has(inboxClaimKey(ID))
      ) {
        memory.store.set(inboxClaimKey(ID), "replacement-token");
        memory.store.set(inboxProcessedKey(ID), "1");
      }
      return origGet(key);
    };

    const result = await claimInboxMessage(ID);

    assert.deepEqual(result, { ok: true, outcome: "processed" });
    assert.equal(memory.store.get(inboxClaimKey(ID)), "replacement-token");
  });

  it("returns a Redis error instead of throwing when processed GET times out", async () => {
    const origGet = memory.get.bind(memory);
    memory.get = async (key) => {
      if (key === inboxProcessedKey(ID)) {
        throw new Error("Inbox Redis timed out");
      }
      return origGet(key);
    };
    const result = await claimInboxMessage(ID);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error, "Inbox Redis timed out");
    }
  });

  it("returns a Redis error when claim verification GET times out", async () => {
    const origGet = memory.get.bind(memory);
    memory.get = async (key) => {
      if (key === inboxClaimKey(ID) && memory.store.has(key)) {
        throw new Error("Inbox Redis timed out");
      }
      return origGet(key);
    };
    const result = await claimInboxMessage(ID);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error, "Inbox Redis timed out");
    }
  });

  it("releases the claim when body extraction fails", async () => {
    const result = await extractUnprocessedInboxMessage(ID, { payload: {} });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /no usable text/);
    }
    assert.equal(memory.store.has(inboxClaimKey(ID)), false);
    assert.equal(memory.store.has(inboxProcessedKey(ID)), false);
  });

  it("marks processed only while the claim token still owns the key", async () => {
    const claimed = await claimInboxMessage(ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won claim");
    }
    const stolen = await markInboxProcessed(ID, "other-worker-token");
    assert.equal(stolen.ok, false);
    if (!stolen.ok) {
      assert.match(stolen.error, /claim/i);
    }
    assert.equal(memory.store.has(inboxProcessedKey(ID)), false);
    assert.equal(memory.store.get(inboxClaimKey(ID)), claimed.token);

    const marked = await markInboxProcessed(ID, claimed.token);
    assert.equal(marked.ok, true);
    assert.equal(memory.store.has(inboxProcessedKey(ID)), true);
    assert.equal(memory.store.has(inboxClaimKey(ID)), false);
  });

  it("does not mark processed after the claim expires", async () => {
    const claimed = await claimInboxMessage(ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won claim");
    }
    memory.store.delete(inboxClaimKey(ID));
    const marked = await markInboxProcessed(ID, claimed.token);
    assert.equal(marked.ok, false);
    if (!marked.ok) {
      assert.match(marked.error, /claim/i);
    }
    assert.equal(memory.store.has(inboxProcessedKey(ID)), false);
    assert.equal(memory.store.has(inboxClaimKey(ID)), false);
  });

  it("returns a parse error for an invalid messageId instead of unprocessed", async () => {
    const result = await isInboxProcessed("bad:id");
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /unsupported characters/);
    }
    assert.equal(memory.store.size, 0);
  });

  it("releases a claim only for the owning token", async () => {
    const claimed = await claimInboxMessage(ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won claim");
    }
    const stolen = await releaseInboxClaim(ID, "other-worker-token");
    assert.equal(stolen.ok, true);
    assert.equal(memory.store.get(inboxClaimKey(ID)), claimed.token);

    const released = await releaseInboxClaim(ID, claimed.token);
    assert.equal(released.ok, true);
    assert.equal(memory.store.has(inboxClaimKey(ID)), false);
  });

  it("rejects release with a missing token or invalid messageId", async () => {
    const claimed = await claimInboxMessage(ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won claim");
    }
    const missing = await releaseInboxClaim(ID, "");
    assert.deepEqual(missing, {
      ok: false,
      error: INBOX_CLAIM_TOKEN_REQUIRED_ERROR,
    });
    assert.equal(memory.store.get(inboxClaimKey(ID)), claimed.token);

    const invalid = await releaseInboxClaim("bad:id", claimed.token);
    assert.equal(invalid.ok, false);
    if (!invalid.ok) {
      assert.match(invalid.error, /unsupported characters/);
    }
    assert.equal(memory.store.get(inboxClaimKey(ID)), claimed.token);
  });

  it("returns a Redis error when release times out", async () => {
    const claimed = await claimInboxMessage(ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won claim");
    }
    memory.deleteIfValue = async () => {
      throw new Error(INBOX_REDIS_TIMEOUT_ERROR);
    };
    const result = await releaseInboxClaim(ID, claimed.token);
    assert.deepEqual(result, { ok: false, error: INBOX_REDIS_TIMEOUT_ERROR });
    assert.equal(memory.store.get(inboxClaimKey(ID)), claimed.token);
  });

  it("renews a claim only for the owning token", async () => {
    const claimed = await claimInboxMessage(ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won claim");
    }
    const stolen = await renewInboxClaim(ID, "other-worker-token");
    assert.deepEqual(stolen, { ok: true, renewed: false });
    assert.equal(memory.store.get(inboxClaimKey(ID)), claimed.token);

    const renewed = await renewInboxClaim(ID, claimed.token);
    assert.deepEqual(renewed, { ok: true, renewed: true });
    assert.equal(memory.store.get(inboxClaimKey(ID)), claimed.token);
  });

  it("rejects renewal with a missing token or invalid messageId", async () => {
    const claimed = await claimInboxMessage(ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won claim");
    }
    const missing = await renewInboxClaim(ID, "");
    assert.deepEqual(missing, {
      ok: false,
      error: INBOX_CLAIM_TOKEN_REQUIRED_ERROR,
    });

    const invalid = await renewInboxClaim("bad:id", claimed.token);
    assert.equal(invalid.ok, false);
    if (!invalid.ok) {
      assert.match(invalid.error, /unsupported characters/);
    }
    assert.equal(memory.store.get(inboxClaimKey(ID)), claimed.token);
  });

  it("returns a Redis error when renewal fails", async () => {
    const claimed = await claimInboxMessage(ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won claim");
    }
    memory.expireIfOwned = async () => {
      throw new Error("ECONNRESET");
    };
    const result = await renewInboxClaim(ID, claimed.token);
    assert.deepEqual(result, { ok: false, error: INBOX_REDIS_UNAVAILABLE_ERROR });
    assert.equal(memory.store.get(inboxClaimKey(ID)), claimed.token);
  });

  it("rejects a processed mark with a missing token", async () => {
    const missing = await markInboxProcessed(ID, "");
    assert.deepEqual(missing, {
      ok: false,
      error: INBOX_CLAIM_TOKEN_REQUIRED_ERROR,
    });
    assert.equal(memory.store.size, 0);
  });

  it("extends claim expiry only for the owning token", async () => {
    const previous = process.env.INBOX_CLAIM_TTL_SECONDS;
    process.env.INBOX_CLAIM_TTL_SECONDS = "30";
    try {
      const claimed = await claimInboxMessage(ID);
      assert.equal(claimed.ok, true);
      if (!claimed.ok || claimed.outcome !== "won") {
        throw new Error("expected a won claim");
      }
      const key = inboxClaimKey(ID);
      const before = memory.expiresAt.get(key);
      assert.equal(typeof before, "number");

      const stolen = await renewInboxClaim(ID, "other-worker-token");
      assert.deepEqual(stolen, { ok: true, renewed: false });
      assert.equal(memory.expiresAt.get(key), before);
      assert.equal(memory.store.get(key), claimed.token);

      process.env.INBOX_CLAIM_TTL_SECONDS = "120";
      const started = Date.now();
      const renewed = await renewInboxClaim(ID, claimed.token);
      const finished = Date.now();
      assert.deepEqual(renewed, { ok: true, renewed: true });
      const after = memory.expiresAt.get(key);
      assert.equal(typeof after, "number");
      if (typeof after === "number") {
        assert.ok(after >= started + 120_000);
        assert.ok(after <= finished + 120_000);
      }
      assert.equal(memory.store.get(key), claimed.token);
    } finally {
      if (previous === undefined) delete process.env.INBOX_CLAIM_TTL_SECONDS;
      else process.env.INBOX_CLAIM_TTL_SECONDS = previous;
    }
  });

  it("does not release or renew an id past the configured max length", async () => {
    const saved = process.env.INBOX_MESSAGE_ID_MAX_CHARS;
    const deleteIfValue = memory.deleteIfValue;
    const expireIfOwned = memory.expireIfOwned;
    let deletes = 0;
    let expires = 0;
    try {
      process.env.INBOX_MESSAGE_ID_MAX_CHARS = "8";
      memory.deleteIfValue = async () => {
        deletes += 1;
        return true;
      };
      memory.expireIfOwned = async () => {
        expires += 1;
        return true;
      };
      const released = await releaseInboxClaim("123456789", "token");
      const renewed = await renewInboxClaim("123456789", "token");
      assert.equal(released.ok, false);
      assert.equal(renewed.ok, false);
      if (!released.ok) {
        assert.match(released.error, /max length/i);
      }
      if (!renewed.ok) {
        assert.match(renewed.error, /max length/i);
      }
      assert.equal(deletes, 0);
      assert.equal(expires, 0);
      assert.equal(memory.store.size, 0);
    } finally {
      memory.deleteIfValue = deleteIfValue;
      memory.expireIfOwned = expireIfOwned;
      if (saved === undefined) delete process.env.INBOX_MESSAGE_ID_MAX_CHARS;
      else process.env.INBOX_MESSAGE_ID_MAX_CHARS = saved;
    }
  });

  it("lets only one concurrent thread claim win", async () => {
    const [first, second] = await Promise.all([
      claimInboxThread("thread-1"),
      claimInboxThread("thread-1"),
    ]);
    assert.equal(first.ok && second.ok, true);
    if (first.ok && second.ok) {
      const outcomes = [first.outcome, second.outcome].sort();
      assert.deepEqual(outcomes, ["lost", "won"]);
    }
    assert.equal(memory.store.has(inboxThreadClaimKey("thread-1")), true);
    assert.equal(memory.store.has(inboxClaimKey("thread-1")), false);
  });

  it("keeps a thread claim off the message claim key", async () => {
    const thread = await claimInboxThread(ID);
    const message = await claimInboxMessage(ID);
    assert.equal(thread.ok, true);
    assert.equal(message.ok, true);
    if (thread.ok && message.ok) {
      assert.equal(thread.outcome, "won");
      assert.equal(message.outcome, "won");
    }
    assert.notEqual(
      memory.store.get(inboxThreadClaimKey(ID)),
      memory.store.get(inboxClaimKey(ID))
    );
  });

  it("returns timeout instead of lost when thread SET times out and the claim key is still empty", async () => {
    const threadId = "thread-timeout-empty";
    const origSet = memory.set.bind(memory);
    memory.set = async (key, value, opts) => {
      if (key === inboxThreadClaimKey(threadId)) {
        throw new Error(INBOX_REDIS_TIMEOUT_ERROR);
      }
      return origSet(key, value, opts);
    };
    const result = await claimInboxThread(threadId);
    assert.deepEqual(result, { ok: false, error: INBOX_REDIS_TIMEOUT_ERROR });
    assert.equal(memory.store.has(inboxThreadClaimKey(threadId)), false);
  });

  it("treats a timed-out thread SET that still committed as a won claim", async () => {
    const threadId = "thread-timeout-won";
    const origSet = memory.set.bind(memory);
    let firstThreadSet = true;
    memory.set = async (key, value, opts) => {
      const result = await origSet(key, value, opts);
      if (firstThreadSet && key === inboxThreadClaimKey(threadId)) {
        firstThreadSet = false;
        throw new Error(INBOX_REDIS_TIMEOUT_ERROR);
      }
      return result;
    };
    const result = await claimInboxThread(threadId);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.outcome, "won");
      assert.equal(typeof result.token, "string");
    }
    assert.equal(
      typeof memory.store.get(inboxThreadClaimKey(threadId)),
      "string"
    );
  });

  it("returns a Redis error when thread claim verification GET times out", async () => {
    const threadId = "thread-verify-timeout";
    const key = inboxThreadClaimKey(threadId);
    const origGet = memory.get.bind(memory);
    let committed: string | undefined;
    memory.get = async (lookup) => {
      if (lookup === key && memory.store.has(lookup)) {
        committed = memory.store.get(lookup);
        throw new Error(INBOX_REDIS_TIMEOUT_ERROR);
      }
      return origGet(lookup);
    };
    const result = await claimInboxThread(threadId);
    assert.deepEqual(result, { ok: false, error: INBOX_REDIS_TIMEOUT_ERROR });
    assert.equal(memory.store.has(key), true);
    assert.equal(memory.store.get(key), committed);
    assert.equal(typeof committed, "string");
  });

  it("returns lost when thread ownership changes during verification", async () => {
    const threadId = "thread-replaced";
    const origGet = memory.get.bind(memory);
    let replaced = false;
    memory.get = async (key) => {
      if (
        !replaced &&
        key === inboxThreadClaimKey(threadId) &&
        memory.store.has(key)
      ) {
        replaced = true;
        memory.store.set(key, "replacement-token");
      }
      return origGet(key);
    };
    const result = await claimInboxThread(threadId);
    assert.deepEqual(result, { ok: true, outcome: "lost" });
    assert.equal(replaced, true);
    assert.equal(
      memory.store.get(inboxThreadClaimKey(threadId)),
      "replacement-token"
    );
  });

  it("rejects an invalid threadId without touching Redis", async () => {
    const result = await claimInboxThread("bad:id");
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /unsupported characters/);
    }
    assert.equal(memory.store.size, 0);
  });

  it("releases a thread claim only for the owning token", async () => {
    const key = inboxThreadClaimKey(THREAD_ID);
    const claimed = await claimInboxThread(THREAD_ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won thread claim");
    }
    const stolen = await releaseInboxThreadClaim(THREAD_ID, "other-worker-token");
    assert.deepEqual(stolen, { ok: true, deleted: false });
    assert.equal(memory.store.get(key), claimed.token);

    const released = await releaseInboxThreadClaim(THREAD_ID, claimed.token);
    assert.deepEqual(released, { ok: true, deleted: true });
    assert.equal(memory.store.has(key), false);
  });

  it("rejects thread release with a missing token or invalid threadId", async () => {
    const key = inboxThreadClaimKey(THREAD_ID);
    const claimed = await claimInboxThread(THREAD_ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won thread claim");
    }
    const missing = await releaseInboxThreadClaim(THREAD_ID, "");
    assert.deepEqual(missing, {
      ok: false,
      error: INBOX_CLAIM_TOKEN_REQUIRED_ERROR,
    });
    assert.equal(memory.store.get(key), claimed.token);

    const invalid = await releaseInboxThreadClaim("bad:id", claimed.token);
    assert.equal(invalid.ok, false);
    if (!invalid.ok) {
      assert.match(invalid.error, /unsupported characters/);
    }
    assert.equal(memory.store.get(key), claimed.token);
  });

  it("returns a Redis error when thread release times out", async () => {
    const key = inboxThreadClaimKey(THREAD_ID);
    const claimed = await claimInboxThread(THREAD_ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won thread claim");
    }
    memory.deleteIfValue = async () => {
      throw new Error(INBOX_REDIS_TIMEOUT_ERROR);
    };
    const result = await releaseInboxThreadClaim(THREAD_ID, claimed.token);
    assert.deepEqual(result, { ok: false, error: INBOX_REDIS_TIMEOUT_ERROR });
    assert.equal(memory.store.get(key), claimed.token);
  });

  it("renews a thread claim only for the owning token", async () => {
    const key = inboxThreadClaimKey(THREAD_ID);
    const claimed = await claimInboxThread(THREAD_ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won thread claim");
    }
    const stolen = await renewInboxThreadClaim(THREAD_ID, "other-worker-token");
    assert.deepEqual(stolen, { ok: true, renewed: false });
    assert.equal(memory.store.get(key), claimed.token);

    const renewed = await renewInboxThreadClaim(THREAD_ID, claimed.token);
    assert.deepEqual(renewed, { ok: true, renewed: true });
    assert.equal(memory.store.get(key), claimed.token);
  });

  it("does not recreate a thread claim when renewal finds it expired or deleted", async () => {
    const key = inboxThreadClaimKey(THREAD_ID);
    const claimed = await claimInboxThread(THREAD_ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won thread claim");
    }

    memory.store.delete(key);
    memory.expiresAt.delete(key);
    const deleted = await renewInboxThreadClaim(THREAD_ID, claimed.token);
    assert.deepEqual(deleted, { ok: true, renewed: false });
    assert.equal(memory.store.has(key), false);

    memory.store.set(key, claimed.token);
    memory.expiresAt.set(key, Date.now() - 1);
    const expired = await renewInboxThreadClaim(THREAD_ID, claimed.token);
    assert.deepEqual(expired, { ok: true, renewed: false });
    assert.equal(memory.store.has(key), false);
    assert.equal(memory.expiresAt.has(key), false);
  });

  it("does not renew a thread claim after the stored token is replaced", async () => {
    const key = inboxThreadClaimKey(THREAD_ID);
    const claimed = await claimInboxThread(THREAD_ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won thread claim");
    }
    const before = memory.expiresAt.get(key);
    memory.store.set(key, "replacement-token");
    const result = await renewInboxThreadClaim(THREAD_ID, claimed.token);
    assert.deepEqual(result, { ok: true, renewed: false });
    assert.equal(memory.store.get(key), "replacement-token");
    assert.equal(memory.expiresAt.get(key), before);
  });

  it("rejects thread renewal with a missing token or invalid threadId", async () => {
    const key = inboxThreadClaimKey(THREAD_ID);
    const claimed = await claimInboxThread(THREAD_ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won thread claim");
    }
    const missing = await renewInboxThreadClaim(THREAD_ID, "");
    assert.deepEqual(missing, {
      ok: false,
      error: INBOX_CLAIM_TOKEN_REQUIRED_ERROR,
    });
    assert.equal(memory.store.get(key), claimed.token);

    const invalid = await renewInboxThreadClaim("bad:id", claimed.token);
    assert.equal(invalid.ok, false);
    if (!invalid.ok) {
      assert.match(invalid.error, /unsupported characters/);
    }
    assert.equal(memory.store.get(key), claimed.token);
  });

  it("returns a Redis error when thread renewal fails", async () => {
    const key = inboxThreadClaimKey(THREAD_ID);
    const claimed = await claimInboxThread(THREAD_ID);
    assert.equal(claimed.ok, true);
    if (!claimed.ok || claimed.outcome !== "won") {
      throw new Error("expected a won thread claim");
    }
    memory.expireIfOwned = async () => {
      throw new Error("ECONNRESET");
    };
    const result = await renewInboxThreadClaim(THREAD_ID, claimed.token);
    assert.deepEqual(result, { ok: false, error: INBOX_REDIS_UNAVAILABLE_ERROR });
    assert.equal(memory.store.get(key), claimed.token);
  });
});
