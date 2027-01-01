import http from "node:http";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { __inboxRedisScriptsForTest } from "../app/api/lib/inbox-processed-store";

const require = createRequire(import.meta.url);

// `npm test` sets this via tests/set-node-env-test.mjs. Plain `node --test` does not.
if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = "test";
}
import {
  createMemoryStore,
  createUpstashRestMock,
  DEFAULT_UPSTASH_REST_TOKEN,
  evalLua,
  listenUpstashRestMock,
  runCommand,
  slidingWindowEval,
} from "../dev/upstash-rest-mock.mjs";

const SLIDING_LIMIT_SCRIPT = `
  local current = redis.call("GET", currentKey)
  local previous = redis.call("GET", previousKey)
  local percentageInCurrent = ( now % window ) / window
  redis.call("INCRBY", currentKey, incrementBy)
  redis.call("PEXPIRE", currentKey, window)
`;
const SLIDING_REMAINING_SCRIPT = `
  local current = redis.call("GET", currentKey)
  local previous = redis.call("GET", previousKey)
  local percentageInCurrent = ( now % window ) / window
`;
const NAME_ONLY_SCRIPT = `
  local requestsInCurrentWindow = redis.call("GET", currentKey)
  redis.call("INCRBY", currentKey, incrementBy)
`;

describe("upstash-rest-mock sliding window", () => {
  it("returns [remaining, limit] and -1 after the token budget is spent", () => {
    const memory = createMemoryStore();
    const keys = ["cur", "prev", ""];
    const now = Date.now();
    const windowMs = 60_000;
    const tokens = 2;
    const first = slidingWindowEval(memory, keys, [tokens, now, windowMs, 1], true);
    const second = slidingWindowEval(memory, keys, [tokens, now, windowMs, 1], true);
    const denied = slidingWindowEval(memory, keys, [tokens, now, windowMs, 1], true);
    assert.deepEqual(first, [1, 2]);
    assert.deepEqual(second, [0, 2]);
    assert.deepEqual(denied, [-1, 2]);
  });

  it("EVALSHA is NOSCRIPT so the SDK can fall back to EVAL", () => {
    const memory = createMemoryStore();
    assert.throws(
      () => runCommand(memory, ["EVALSHA", "deadbeef", 1, "k"]),
      /NOSCRIPT/
    );
  });

  it("EVAL of a GET script returns the stored string", () => {
    const memory = createMemoryStore();
    runCommand(memory, ["SET", "inbox:processed:m1", "1"]);
    assert.equal(
      evalLua(memory, 'return redis.call("GET", KEYS[1])', ["inbox:processed:m1"], []),
      "1"
    );
  });

  it("EVAL of the sliding-window script uses INCRBY vs remaining shapes", () => {
    const memory = createMemoryStore();
    const now = Date.now();
    const allowed = evalLua(
      memory,
      SLIDING_LIMIT_SCRIPT,
      ["cur", "prev", ""],
      ["1", String(now), "60000", "1"]
    );
    assert.deepEqual(allowed, [0, 1]);
    const remaining = evalLua(
      memory,
      SLIDING_REMAINING_SCRIPT,
      ["cur", "prev", ""],
      ["1", String(now), "60000"]
    );
    assert.deepEqual(remaining, [0, 1]);
  });

  it("does not treat a requestsInCurrentWindow mention as the sliding-window script", () => {
    const memory = createMemoryStore();
    assert.throws(
      () =>
        evalLua(
          memory,
          NAME_ONLY_SCRIPT,
          ["cur", "prev", ""],
          ["1", String(Date.now()), "60000", "1"]
        ),
      /unknown lua script/
    );
  });

  it("targets @upstash/ratelimit 2.x slidingWindow without reading its bundle", async () => {
    const loaded: unknown = require("@upstash/ratelimit/package.json");
    const version =
      loaded !== null &&
      typeof loaded === "object" &&
      "version" in loaded &&
      typeof loaded.version === "string"
        ? loaded.version.replace(/^v/, "")
        : "";
    assert.match(version, /^2\./);

    const { server } = listenUpstashRestMock({ port: 0, token: "tok" });
    const port = await new Promise<number>((resolve) => {
      server.once("listening", () => {
        const address = server.address();
        if (address && typeof address === "object") resolve(address.port);
      });
    });
    try {
      const redis = new Redis({ url: `http://127.0.0.1:${port}`, token: "tok" });
      const ratelimit = new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(2, "60 s"),
        prefix: "rl-test",
        ephemeralCache: false,
        analytics: false,
      });
      const first = await ratelimit.limit("user");
      const second = await ratelimit.limit("user");
      const denied = await ratelimit.limit("user");
      assert.equal(first.success, true);
      assert.equal(first.limit, 2);
      assert.equal(first.remaining, 1);
      assert.equal(first.reason, undefined);
      assert.equal(second.success, true);
      assert.equal(second.remaining, 0);
      assert.equal(denied.success, false);
      assert.equal(denied.remaining, 0);
      assert.equal(denied.limit, 2);
      assert.equal(denied.reason, undefined);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("upstash-rest-mock inbox scripts", () => {
  it("matches production claim completion, renewal, and release", () => {
    const scripts = __inboxRedisScriptsForTest();
    const memory = createMemoryStore();

    runCommand(memory, ["SET", "claim", "token-a"]);
    assert.equal(
      evalLua(memory, scripts.markProcessedIfOwned, ["claim", "processed"], ["other", "0"]),
      0
    );
    assert.equal(runCommand(memory, ["GET", "claim"]), "token-a");
    assert.equal(runCommand(memory, ["GET", "processed"]), null);
    assert.equal(
      evalLua(memory, scripts.markProcessedIfOwned, ["claim", "processed"], ["token-a", "0"]),
      1
    );
    assert.equal(runCommand(memory, ["GET", "claim"]), null);
    assert.equal(runCommand(memory, ["GET", "processed"]), "1");
    assert.equal(runCommand(memory, ["TTL", "processed"]), -1);

    runCommand(memory, ["SET", "renew", "token-a"]);
    assert.equal(runCommand(memory, ["TTL", "renew"]), -1);
    assert.equal(
      evalLua(memory, scripts.expireIfOwned, ["renew"], ["other", "30"]),
      0
    );
    assert.equal(runCommand(memory, ["GET", "renew"]), "token-a");
    assert.equal(runCommand(memory, ["TTL", "renew"]), -1);
    assert.equal(
      evalLua(memory, scripts.expireIfOwned, ["renew"], ["token-a", "30"]),
      1
    );
    assert.equal(runCommand(memory, ["GET", "renew"]), "token-a");
    assert.ok(Number(runCommand(memory, ["TTL", "renew"])) > 0);

    assert.equal(evalLua(memory, scripts.deleteIfValue, ["renew"], ["other"]), 0);
    assert.equal(runCommand(memory, ["GET", "renew"]), "token-a");
    assert.equal(evalLua(memory, scripts.deleteIfValue, ["renew"], ["token-a"]), 1);
    assert.equal(runCommand(memory, ["GET", "renew"]), null);
  });

  it("still recognizes mark scripts when a string literal contains --", () => {
    const scripts = __inboxRedisScriptsForTest();
    const memory = createMemoryStore();
    const script = `local _ = "https://ex--ample.test"\n${scripts.markProcessedIfOwned.trim()}`;
    runCommand(memory, ["SET", "claim", "token-a"]);
    assert.equal(evalLua(memory, script, ["claim", "processed"], ["token-a", "30"]), 1);
    assert.equal(runCommand(memory, ["GET", "claim"]), null);
    assert.equal(runCommand(memory, ["GET", "processed"]), "1");
  });

  it("recognizes a mark script when -- sits inside a long-bracket string on the same line", () => {
    const scripts = __inboxRedisScriptsForTest();
    const memory = createMemoryStore();
    const body = scripts.markProcessedIfOwned.trim().replace(/\s+/g, " ");
    const script = `local _ = [[keep -- dashes]] ${body}`;
    const leveled = `local _ = [=[keep -- dashes]=] ${body}`;
    runCommand(memory, ["SET", "claim", "token-a"]);
    assert.equal(evalLua(memory, script, ["claim", "processed"], ["token-a", "30"]), 1);
    runCommand(memory, ["SET", "claim", "token-a"]);
    assert.equal(evalLua(memory, leveled, ["claim", "processed"], ["token-a", "30"]), 1);
    assert.equal(runCommand(memory, ["GET", "claim"]), null);
    assert.equal(runCommand(memory, ["GET", "processed"]), "1");
  });

  it("recognizes ownership scripts with line comments outside strings", () => {
    const memory = createMemoryStore();
    const script =
      'local note = "keep -- dashes"\n' +
      "-- between statements\n" +
      'local current = redis.call("GET", KEYS[1])\r\n' +
      "-- crlf comment\r\n" +
      "if current ~= ARGV[1] then return 0 end\n" +
      'if tonumber(ARGV[2]) > 0 then redis.call("SET", KEYS[2], "1", "EX", ARGV[2]) ' +
      'else redis.call("SET", KEYS[2], "1") end\n' +
      'redis.call("DEL", KEYS[1])\n' +
      "return 1 -- eof comment";
    runCommand(memory, ["SET", "claim", "token-a"]);
    assert.equal(evalLua(memory, script, ["claim", "processed"], ["token-a", "0"]), 1);
    assert.equal(runCommand(memory, ["GET", "claim"]), null);
    assert.equal(runCommand(memory, ["GET", "processed"]), "1");
  });

  it("does not treat a redis.call argument prefix as the ownership command", () => {
    const memory = createMemoryStore();
    runCommand(memory, ["SET", "claim", "token-a"]);
    const markSetConcat = `
local current = redis.call("GET", KEYS[1])
if current ~= ARGV[1] then
  return 0
end
if tonumber(ARGV[2]) > 0 then
  redis.call("SET", KEYS[2], "1" .. "x", "EX", ARGV[2])
else
  redis.call("SET", KEYS[2], "1" .. "x")
end
redis.call("DEL", KEYS[1])
return 1
`;
    const markDelConcat = `
local current = redis.call("GET", KEYS[1])
if current ~= ARGV[1] then
  return 0
end
if tonumber(ARGV[2]) > 0 then
  redis.call("SET", KEYS[2], "1", "EX", ARGV[2])
else
  redis.call("SET", KEYS[2], "1")
end
redis.call("DEL", KEYS[1] .. "")
return 1
`;
    assert.throws(
      () => evalLua(memory, markSetConcat, ["claim", "processed"], ["token-a", "0"]),
      /unknown lua script/
    );
    assert.throws(
      () => evalLua(memory, markDelConcat, ["claim", "processed"], ["token-a", "0"]),
      /unknown lua script/
    );
    assert.equal(runCommand(memory, ["GET", "claim"]), "token-a");
    assert.equal(runCommand(memory, ["GET", "processed"]), null);
  });

  it("accepts ownership scripts when only quotes or whitespace change", () => {
    const scripts = __inboxRedisScriptsForTest();
    const mark = `
local current = redis.call('GET', KEYS[1])
if current ~= ARGV[1] then
  return 0
end
if tonumber( ARGV[2] ) > 0 then
  redis.call('SET', KEYS[2], '1', 'EX', ARGV[2])
else
  redis.call('SET', KEYS[2], '1')
end
redis.call('DEL', KEYS[1])
return 1
`;
    const expire = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('EXPIRE', KEYS[1], tonumber( ARGV[2] ))
else
  return 0
end
`;
    const del = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
else
  return 0
end
`;
    assert.notEqual(mark, scripts.markProcessedIfOwned);
    assert.notEqual(expire, scripts.expireIfOwned);
    assert.notEqual(del, scripts.deleteIfValue);
    const memory = createMemoryStore();
    runCommand(memory, ["SET", "claim", "token-a"]);
    assert.equal(evalLua(memory, mark, ["claim", "processed"], ["token-a", "30"]), 1);
    assert.equal(runCommand(memory, ["GET", "claim"]), null);
    assert.equal(runCommand(memory, ["GET", "processed"]), "1");
    assert.ok(Number(runCommand(memory, ["TTL", "processed"])) > 0);

    runCommand(memory, ["SET", "renew", "token-a"]);
    assert.equal(evalLua(memory, expire, ["renew"], ["token-a", "30"]), 1);
    assert.ok(Number(runCommand(memory, ["TTL", "renew"])) > 0);
    assert.equal(evalLua(memory, del, ["renew"], ["token-a"]), 1);
    assert.equal(runCommand(memory, ["GET", "renew"]), null);
  });

  it("does not route near-miss ownership text to the production scripts", () => {
    const memory = createMemoryStore();
    runCommand(memory, ["SET", "claim", "token-a"]);
    assert.throws(
      () =>
        evalLua(
          memory,
          'redis.call("set", KEYS[2], "1")',
          ["claim", "processed"],
          ["token-a", "0"]
        ),
      /unknown lua script/
    );
    assert.equal(runCommand(memory, ["GET", "claim"]), "token-a");
    assert.throws(
      () => evalLua(memory, 'redis.call("expire", KEYS[1], ARGV[2])', ["claim"], ["token-a", "30"]),
      /unknown lua script/
    );
    assert.throws(
      () => evalLua(memory, 'redis.call("del", KEYS[1])', ["claim"], ["token-a"]),
      /unknown lua script/
    );
    assert.equal(runCommand(memory, ["GET", "claim"]), "token-a");
  });

  it("does not route ownership scripts that use the other comparison operator", () => {
    const memory = createMemoryStore();
    runCommand(memory, ["SET", "claim", "token-a"]);
    const markWithEquals = `
local current = redis.call("GET", KEYS[1])
if current == ARGV[1] then
  return 0
end
if tonumber(ARGV[2]) > 0 then
  redis.call("SET", KEYS[2], "1", "EX", ARGV[2])
else
  redis.call("SET", KEYS[2], "1")
end
redis.call("DEL", KEYS[1])
return 1
`;
    const expireWithNotEquals = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then
  return redis.call("EXPIRE", KEYS[1], tonumber(ARGV[2]))
else
  return 0
end
`;
    const deleteWithNotEquals = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;
    assert.throws(
      () => evalLua(memory, markWithEquals, ["claim", "processed"], ["token-a", "0"]),
      /unknown lua script/
    );
    assert.throws(
      () => evalLua(memory, expireWithNotEquals, ["claim"], ["token-a", "30"]),
      /unknown lua script/
    );
    assert.throws(
      () => evalLua(memory, deleteWithNotEquals, ["claim"], ["token-a"]),
      /unknown lua script/
    );
    assert.equal(runCommand(memory, ["GET", "claim"]), "token-a");
    assert.equal(runCommand(memory, ["GET", "processed"]), null);
    assert.equal(runCommand(memory, ["TTL", "claim"]), -1);
  });

  it("does not route semantic near misses to ownership handlers", () => {
    const memory = createMemoryStore();
    runCommand(memory, ["SET", "claim", "token-a"]);
    runCommand(memory, ["SET", "other", "token-a"]);
    runCommand(memory, ["SET", "renew", "token-a"]);

    const markWrongSetValue = `
local current = redis.call("GET", KEYS[1])
if current ~= ARGV[1] then
  return 0
end
if tonumber(ARGV[2]) > 0 then
  redis.call("SET", KEYS[2], "9", "EX", ARGV[2])
else
  redis.call("SET", KEYS[2], "9")
end
redis.call("DEL", KEYS[1])
return 1
`;
    assert.throws(
      () => evalLua(memory, markWrongSetValue, ["claim", "processed"], ["token-a", "0"]),
      /unknown lua script/
    );
    assert.equal(runCommand(memory, ["GET", "claim"]), "token-a");
    assert.equal(runCommand(memory, ["GET", "processed"]), null);

    const markDelWrongKey = `
local current = redis.call("GET", KEYS[1])
if current ~= ARGV[1] then
  return 0
end
if tonumber(ARGV[2]) > 0 then
  redis.call("SET", KEYS[2], "1", "EX", ARGV[2])
else
  redis.call("SET", KEYS[2], "1")
end
redis.call("DEL", KEYS[2])
return 1
`;
    assert.throws(
      () => evalLua(memory, markDelWrongKey, ["claim", "processed"], ["token-a", "0"]),
      /unknown lua script/
    );
    assert.equal(runCommand(memory, ["GET", "claim"]), "token-a");

    assert.throws(
      () =>
        evalLua(
          memory,
          'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("expire", KEYS[2], tonumber(ARGV[2])) else return 0 end',
          ["renew"],
          ["token-a", "30"]
        ),
      /unknown lua script/
    );
    assert.equal(runCommand(memory, ["GET", "renew"]), "token-a");
    assert.equal(runCommand(memory, ["TTL", "renew"]), -1);

    assert.throws(
      () =>
        evalLua(
          memory,
          'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[2]) else return 0 end',
          ["other"],
          ["token-a"]
        ),
      /unknown lua script/
    );
    assert.equal(runCommand(memory, ["GET", "other"]), "token-a");

    const markWithoutOwnershipCheck = `
local current = redis.call("GET", KEYS[1])
if tonumber(ARGV[2]) > 0 then
  redis.call("SET", KEYS[2], "1", "EX", ARGV[2])
else
  redis.call("SET", KEYS[2], "1")
end
redis.call("DEL", KEYS[1])
return 1
`;
    assert.throws(
      () => evalLua(memory, markWithoutOwnershipCheck, ["claim", "processed"], ["token-a", "0"]),
      /unknown lua script/
    );
    assert.equal(runCommand(memory, ["GET", "claim"]), "token-a");
  });
});

describe("upstash-rest-mock SET expiry", () => {
  it("clears an existing TTL when SET has no EX or PX", () => {
    const memory = createMemoryStore();
    assert.equal(runCommand(memory, ["SET", "k", "v", "EX", "60"]), "OK");
    assert.ok(Number(runCommand(memory, ["TTL", "k"])) > 0);
    assert.equal(runCommand(memory, ["SET", "k", "v2"]), "OK");
    assert.equal(runCommand(memory, ["GET", "k"]), "v2");
    assert.equal(runCommand(memory, ["TTL", "k"]), -1);
  });

  it("keeps the existing TTL on INCRBY", () => {
    const memory = createMemoryStore();
    runCommand(memory, ["SET", "k", "1", "PX", "60000"]);
    assert.equal(runCommand(memory, ["INCRBY", "k", "2"]), 3);
    assert.ok(Number(runCommand(memory, ["TTL", "k"])) > 0);
    assert.equal(runCommand(memory, ["GET", "k"]), "3");
  });
});

type MockHandle = ReturnType<typeof createUpstashRestMock>["handle"];

async function callHandle(
  handle: MockHandle,
  init: {
    url?: string;
    authorization?: string;
    body?: unknown;
    raw?: string;
    headers?: Record<string, string>;
  }
): Promise<{ status: number; body: unknown }> {
  const raw =
    init.raw ?? (init.body === undefined ? "" : JSON.stringify(init.body));
  const req = Object.assign(
    (async function* () {
      if (raw) yield Buffer.from(raw);
    })(),
    {
      method: "POST",
      url: init.url ?? "/",
      headers: { authorization: init.authorization, ...init.headers },
    }
  );
  let status = 0;
  let payload = "";
  await handle(req, {
    writeHead(code: number) {
      status = code;
    },
    end(body: string) {
      payload = body;
    },
  });
  const body: unknown = payload ? JSON.parse(payload) : null;
  return { status, body };
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

describe("createUpstashRestMock handle", () => {
  it("supports the hosted rate limiter's EVALSHA fallback without a network call", async (t) => {
    const restMock = createUpstashRestMock({ token: "tok" });
    const commands: string[] = [];
    t.mock.method(Date, "now", () => 1_800_000_000_000);
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      const target = new URL(url);
      assert.equal(target.hostname, "mock.upstash.io");
      assert.equal(typeof init?.body, "string");
      const command: unknown = JSON.parse(String(init?.body));
      assert.ok(Array.isArray(command));
      for (const entry of Array.isArray(command[0]) ? command : [command]) {
        assert.ok(Array.isArray(entry));
        const name = String(entry[0]).toLowerCase();
        commands.push(name);
        if (name === "eval") assert.match(String(entry[1]), /^#!lua flags=allow-key-locking/);
      }
      const headers = Object.fromEntries(new Headers(init?.headers));
      const result = await callHandle(restMock.handle, {
        authorization: headers.authorization,
        url: target.pathname,
        headers,
        body: command,
      });
      return Response.json(result.body, { status: result.status });
    });

    const ratelimit = new Ratelimit({
      redis: new Redis({ url: "https://mock.upstash.io", token: "tok" }),
      limiter: Ratelimit.slidingWindow(1, "60 s"),
      ephemeralCache: false,
      analytics: false,
    });
    assert.equal((await ratelimit.limit("user")).success, true);
    assert.deepEqual(commands.slice(0, 2), ["evalsha", "eval"]);
    assert.equal((await ratelimit.limit("user")).success, false);
  });

  it("returns raw Redis strings unless Upstash-Encoding is base64", async () => {
    const mock = createUpstashRestMock({ token: "tok" });
    mock.runCommand(["SET", "inbox:processed:m1", "1"]);
    mock.runCommand(["SET", "name", "Ada"]);

    const pipeline = await callHandle(mock.handle, {
      url: "/pipeline",
      authorization: "Bearer tok",
      body: [["PING"], ["GET", "inbox:processed:m1"], ["INCR", "n"]],
    });
    assert.equal(pipeline.status, 200);
    assert.deepEqual(pipeline.body, [
      { result: "PONG" },
      { result: "1" },
      { result: 1 },
    ]);

    const raw = await callHandle(mock.handle, {
      authorization: "Bearer tok",
      body: ["GET", "name"],
    });
    assert.equal(raw.status, 200);
    assert.deepEqual(raw.body, { result: "Ada" });

    const encoded = await callHandle(mock.handle, {
      authorization: "Bearer tok",
      headers: { "Upstash-Encoding": "base64" },
      body: ["GET", "inbox:processed:m1"],
    });
    assert.equal(encoded.status, 200);
    assert.deepEqual(encoded.body, {
      result: Buffer.from("1", "utf8").toString("base64"),
    });
  });

  it("reports invalid JSON from the request handler and keeps an empty body as no command", async () => {
    const mock = createUpstashRestMock({ token: "tok" });
    const invalid = await callHandle(mock.handle, {
      authorization: "Bearer tok",
      raw: "{",
    });
    assert.equal(invalid.status, 200);
    assert.equal(typeof (invalid.body as { error?: unknown }).error, "string");

    const empty = await callHandle(mock.handle, {
      authorization: "Bearer tok",
      raw: "",
    });
    assert.equal(empty.status, 200);
    assert.match(String((empty.body as { error?: unknown }).error), /empty command/);
  });

  it("returns HTTP 401 when authorization is missing or invalid", async () => {
    const mock = createUpstashRestMock({ token: "tok" });
    const missing = await callHandle(mock.handle, { body: ["PING"] });
    const invalid = await callHandle(mock.handle, {
      authorization: "Bearer wrong",
      body: ["PING"],
    });
    assert.equal(missing.status, 401);
    assert.deepEqual(missing.body, { error: "Unauthorized" });
    assert.equal(invalid.status, 401);
    assert.deepEqual(invalid.body, { error: "Unauthorized" });
  });

  it("resolves the bearer token from options, UPSTASH_REST_TOKEN, then UPSTASH_REDIS_REST_TOKEN", async () => {
    const savedRest = process.env.UPSTASH_REST_TOKEN;
    const savedRedis = process.env.UPSTASH_REDIS_REST_TOKEN;
    try {
      process.env.UPSTASH_REST_TOKEN = "rest-token";
      process.env.UPSTASH_REDIS_REST_TOKEN = "redis-token";
      const fromOption = createUpstashRestMock({ token: "opt-token" });
      assert.equal(
        (await callHandle(fromOption.handle, { authorization: "Bearer opt-token", body: ["PING"] })).status,
        200
      );
      assert.equal(
        (await callHandle(fromOption.handle, { authorization: "Bearer rest-token", body: ["PING"] })).status,
        401
      );

      const fromRest = createUpstashRestMock();
      assert.equal(
        (await callHandle(fromRest.handle, { authorization: "Bearer rest-token", body: ["PING"] })).status,
        200
      );
      assert.equal(
        (await callHandle(fromRest.handle, { authorization: "Bearer redis-token", body: ["PING"] })).status,
        401
      );

      delete process.env.UPSTASH_REST_TOKEN;
      const fromRedis = createUpstashRestMock();
      assert.equal(
        (await callHandle(fromRedis.handle, { authorization: "Bearer redis-token", body: ["PING"] })).status,
        200
      );
      assert.equal(
        (await callHandle(fromRedis.handle, { authorization: `Bearer ${DEFAULT_UPSTASH_REST_TOKEN}`, body: ["PING"] })).status,
        401
      );

      delete process.env.UPSTASH_REDIS_REST_TOKEN;
      const fromDefault = createUpstashRestMock();
      assert.equal(
        (
          await callHandle(fromDefault.handle, {
            authorization: `Bearer ${DEFAULT_UPSTASH_REST_TOKEN}`,
            body: ["PING"],
          })
        ).status,
        200
      );
    } finally {
      restoreEnv("UPSTASH_REST_TOKEN", savedRest);
      restoreEnv("UPSTASH_REDIS_REST_TOKEN", savedRedis);
    }
  });

  it("keeps serving after a client aborts a POST", async () => {
    const { server } = listenUpstashRestMock({ port: 0, token: "tok" });
    const port = await new Promise<number>((resolve) => {
      server.once("listening", () => {
        const address = server.address();
        if (address && typeof address === "object") resolve(address.port);
      });
    });
    const rejections: unknown[] = [];
    const onRejection = (error: unknown) => {
      rejections.push(error);
    };
    process.on("unhandledRejection", onRejection);
    try {
      const abortSocketClosed = new Promise<void>((resolve) => {
        server.once("connection", (socket) => {
          socket.once("close", () => resolve());
        });
      });
      await new Promise<void>((resolve) => {
        const req = http.request({
          hostname: "127.0.0.1",
          port,
          method: "POST",
          path: "/",
          headers: { authorization: "Bearer tok", "content-length": "100000" },
        });
        req.on("error", () => resolve());
        req.write("partial", () => {
          req.destroy();
        });
      });
      await abortSocketClosed;
      const status = await new Promise<number | string>((resolve) => {
        const req = http.get({ hostname: "127.0.0.1", port, path: "/health" }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", (error) =>
          resolve("code" in error && typeof error.code === "string" ? error.code : "down")
        );
      });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      assert.deepEqual(rejections, []);
      assert.equal(status, 200);
    } finally {
      process.off("unhandledRejection", onRejection);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
