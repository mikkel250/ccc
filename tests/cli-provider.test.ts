import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import {
  callCli,
  CliProviderError,
  getCliCallDeadlineMs,
  getCliErrorKind,
  isCliUsageLimitError,
  parseCliModel,
  type CliErrorKind,
} from "../app/api/lib/cli-provider";
import {
  callAnthropic,
  chat,
  detectProvider,
  dispatchProvider,
  isLlmServiceError,
  type ChatOptions,
} from "../app/api/lib/llm";
import { getTailorModel } from "../lib/env";

const FAKE_CLI = path.join(__dirname, "fixtures", "fake-cli", "fake-cli.mjs");
const DEFAULT_FIXED_PROMPT =
  "Follow the instructions in the <system> block of the input and reply with the requested output only.";
const SYSTEM = "PRIVATE_SYSTEM prompt";
const USER = "PRIVATE_USER asks about quota";
const MESSAGES = [{ role: "user" as const, content: USER }];

interface Invocation {
  argv: string[];
  envKeys: string[];
  cwd: string;
  cwdEntries: string[];
  stdin: string;
  pid: number;
}

let originalEnv: NodeJS.ProcessEnv;
let workDir: string;
let recordFile: string;

beforeEach(() => {
  originalEnv = { ...process.env };
  workDir = mkdtempSync(path.join(tmpdir(), "cli-provider-test-"));
  recordFile = path.join(workDir, "record.jsonl");
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("CLI_")) delete process.env[key];
  }
  delete process.env.VERCEL_ENV;
  delete process.env.RAILWAY_ENVIRONMENT;
  Object.assign(process.env, {
    CLI_PROVIDERS_ENABLED: "true",
    CLI_CLAUDE_BIN: FAKE_CLI,
    CLI_PI_BIN: FAKE_CLI,
    CLI_CURSOR_BIN: FAKE_CLI,
    CLI_ENV_PASSTHROUGH: "FAKE_CLI_RECORD,FAKE_CLI_SCENARIO,FAKE_CLI_LEAK",
    CLI_AUTH_CHECK_TTL_MS: "0",
    FAKE_CLI_RECORD: recordFile,
    FAKE_CLI_SCENARIO: "success",
  });
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

function records(): Array<Record<string, unknown>> {
  if (!existsSync(recordFile)) return [];
  return readFileSync(recordFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function invocations(): Invocation[] {
  return records().filter((r) => "argv" in r) as unknown as Invocation[];
}

/** The last invocation that was a model run rather than a login check. */
function modelRun(): Invocation {
  const run = invocations()
    .filter((i) => i.argv[0] !== "auth")
    .at(-1);
  assert.ok(run, "expected a model run");
  return run;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A signalled process stays visible until its parent reaps it, so this waits a
 * bounded moment for that. It sends nothing itself.
 */
async function assertDead(pid: number, what: string): Promise<void> {
  const giveUpAt = Date.now() + 2_000;
  while (isAlive(pid) && Date.now() < giveUpAt) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(isAlive(pid), false, `${what} (pid ${pid}) is still running`);
}

function grandchildPid(): number {
  const pid = records().find((r) => "grandchildPid" in r)?.grandchildPid;
  assert.equal(typeof pid, "number", "the fake CLI started a grandchild");
  return pid as number;
}

async function untilReady(): Promise<void> {
  while (!records().some((r) => r.ready)) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function run(model: string, options: ChatOptions = {}) {
  return callCli(MESSAGES, SYSTEM, { model, ...options });
}

async function failureOf(work: Promise<unknown>): Promise<CliProviderError> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof CliProviderError, String(error));
    return error;
  }
  assert.fail("expected a CliProviderError");
}

async function assertFailure(
  work: Promise<unknown>,
  kind: CliErrorKind
): Promise<CliProviderError> {
  const error = await failureOf(work);
  assert.equal(error.kind, kind, error.message);
  assert.doesNotMatch(error.message, /PRIVATE_/);
  assert.equal(isLlmServiceError(error.message), true, error.message);
  return error;
}

const MODELS = {
  claude: "cli/claude/opus",
  pi: "cli/pi/openai-codex/gpt-x",
  cursor: "cli/cursor/composer-2.5",
};

describe("cli provider routing", () => {
  it("registers cli as a namespaced provider", () => {
    assert.equal(detectProvider("cli/claude/opus"), "cli");
    process.env.TAILOR_MODEL = "cli/claude/opus";
    assert.equal(getTailorModel(), "cli/claude/opus");
  });

  it("parses the tool and keeps the rest of the string as the model", () => {
    assert.deepEqual(parseCliModel("cli/pi/openai-codex/gpt-x"), {
      tool: "pi",
      model: "openai-codex/gpt-x",
    });
    assert.deepEqual(parseCliModel("cli/claude/opus"), {
      tool: "claude",
      model: "opus",
    });
  });

  it("rejects an unknown tool and a missing model", () => {
    assert.throws(() => parseCliModel("cli/gemini/pro"), /unknown tool/);
    assert.throws(() => parseCliModel("cli/claude"), /cli\/<tool>\/<model>/);
    assert.throws(() => parseCliModel("cli/pi/gpt-x"), /pi-provider/);
    assert.throws(() => parseCliModel("anthropic/sonnet"), /cli\/<tool>/);
  });

  it("refuses the direct Codex CLI before anything is spawned", async () => {
    // A codex binary on PATH must not be reachable through any spelling.
    process.env.CLI_CODEX_BIN = FAKE_CLI;
    for (const model of ["cli/codex/gpt-y", "cli/codex/openai/gpt-y"]) {
      const error = await assertFailure(run(model), "config");
      assert.equal(
        error.message,
        "CLI provider: the direct Codex CLI is not supported; use cli/pi/openai-codex/<model>"
      );
    }
    assert.deepEqual(records(), []);
  });

  for (const model of [
    "cli/claude/--dangerously-skip-permissions",
    "cli/claude/-m",
    "cli/claude/opus --tools all",
    "cli/claude/opus\n--tools",
    "cli/claude/op\u0000us",
    "cli/claude/opus;id",
    "cli/pi/--no-session/gpt-x",
    "cli/pi/openai-codex/-gpt-x",
    "cli/pi/openai-codex/gpt x",
    "cli/pi/openai-codex//gpt-x",
    "cli/cursor/$(id)",
  ]) {
    it(`refuses the unsafe model name ${JSON.stringify(model)} before anything is spawned`, async () => {
      const error = await assertFailure(run(model), "config");
      assert.equal(
        error.message.includes(model.split("/").slice(2).join("/")),
        false,
        "the value is not echoed"
      );
      assert.deepEqual(records(), []);
    });
  }

  it("accepts the punctuation real model names use", () => {
    for (const name of ["opus[1m]", "claude-sonnet-4.5", "gpt-5.4:max", "auto"]) {
      assert.equal(parseCliModel(`cli/claude/${name}`).model, name);
    }
    assert.equal(
      parseCliModel("cli/pi/openrouter/vendor/model_v2@beta").model,
      "openrouter/vendor/model_v2@beta"
    );
  });

  for (const effort of ["--bare", "high --bare", "high\n", "", "hi/gh"]) {
    it(`refuses the unsafe effort value ${JSON.stringify(effort)} before anything is spawned`, async () => {
      for (const model of [MODELS.claude, MODELS.pi]) {
        const error = await assertFailure(
          run(model, { reasoningEffort: effort as ChatOptions["reasoningEffort"] }),
          "config"
        );
        if (effort) assert.equal(error.message.includes(effort), false);
      }
      assert.deepEqual(records(), []);
    });
  }

  it("dispatchProvider sends the full model string to the cli provider", async () => {
    const response = await dispatchProvider("cli", MESSAGES, SYSTEM, {
      model: MODELS.claude,
    });
    assert.equal(response.content, "claude says hi");
    assert.equal(response.model, MODELS.claude);
  });
});

describe("cli provider flags", () => {
  it("runs claude with the isolation flags", async () => {
    await run(MODELS.claude);
    assert.deepEqual(modelRun().argv, [
      "-p",
      "--output-format",
      "json",
      "--model",
      "opus",
      "--tools",
      "",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--no-session-persistence",
      "--setting-sources",
      "",
      "--system-prompt",
      DEFAULT_FIXED_PROMPT,
    ]);
  });

  it("adds claude --effort when reasoning effort is set", async () => {
    await run(MODELS.claude, { reasoningEffort: "high" });
    assert.deepEqual(modelRun().argv.slice(-2), ["--effort", "high"]);
  });

  it("runs pi with the isolation flags and thinking level", async () => {
    await run(MODELS.pi, { reasoningEffort: "low" });
    assert.deepEqual(modelRun().argv, [
      "-p",
      "--no-tools",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-context-files",
      "--no-mcp",
      "--no-session",
      "--mode",
      "json",
      "--model",
      "openai-codex/gpt-x",
      "--thinking",
      "low",
      "--system-prompt",
      DEFAULT_FIXED_PROMPT,
    ]);
  });

  it("omits pi --thinking when effort is unset and maps none to off", async () => {
    await run(MODELS.pi);
    assert.equal(modelRun().argv.includes("--thinking"), false);
    await run(MODELS.pi, { reasoningEffort: "none" });
    const { argv } = modelRun();
    assert.equal(argv[argv.indexOf("--thinking") + 1], "off");
  });

  it("runs cursor with the isolation flags", async () => {
    await run(MODELS.cursor, { reasoningEffort: "high" });
    assert.deepEqual(modelRun().argv, [
      "-p",
      "--output-format",
      "json",
      "--model",
      "composer-2.5",
      "--tools",
      "",
      "--disable-web-search",
      "--no-memory",
      "--no-subagents",
      "--no-plan",
      "--system-prompt-override",
      DEFAULT_FIXED_PROMPT,
    ]);
  });
});

describe("cli provider prompt delivery", () => {
  it("sends the system prompt and messages on stdin only", async () => {
    await callCli(
      [
        { role: "user", content: USER },
        { role: "assistant", content: "PRIVATE_ASSISTANT" },
      ],
      SYSTEM,
      { model: MODELS.claude }
    );
    const { argv, stdin } = modelRun();
    assert.equal(
      stdin,
      `<system>\n${SYSTEM}\n</system>\n\n<user>\n${USER}\n</user>\n\n<assistant>\nPRIVATE_ASSISTANT\n</assistant>\n`
    );
    assert.doesNotMatch(argv.join(" "), /PRIVATE_/);
  });

  it("takes the fixed system prompt argument from CLI_FIXED_SYSTEM_PROMPT", async () => {
    process.env.CLI_FIXED_SYSTEM_PROMPT = "Do the task.";
    await run(MODELS.claude);
    const { argv } = modelRun();
    assert.equal(argv[argv.indexOf("--system-prompt") + 1], "Do the task.");
  });
});

describe("cli provider isolation", () => {
  it("uses a fresh empty temp directory and removes it", async () => {
    await run(MODELS.claude);
    const first = modelRun();
    await run(MODELS.claude);
    const second = modelRun();
    assert.deepEqual(first.cwdEntries, []);
    assert.notEqual(first.cwd, second.cwd);
    assert.notEqual(first.cwd, process.cwd());
    assert.equal(existsSync(first.cwd), false);
    assert.equal(existsSync(second.cwd), false);
  });

  it("removes the temp directory after a failed run", async () => {
    process.env.FAKE_CLI_SCENARIO = "bad_json";
    await assertFailure(run(MODELS.claude), "bad_output");
    for (const invocation of invocations()) {
      assert.equal(existsSync(invocation.cwd), false);
    }
  });

  it("passes only allowlisted and listed environment variables, never credentials", async () => {
    const denied = [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CODEX_HOME",
      "CLAUDE_CODE_USE_BEDROCK",
      "CURSOR_API_KEY",
      "OPENAI_API_KEY",
    ];
    for (const key of denied) process.env[key] = "secret";
    process.env.UNLISTED_VARIABLE = "x";
    process.env.LISTED_VARIABLE = "x";
    process.env.CLI_ENV_PASSTHROUGH = [
      "FAKE_CLI_RECORD",
      " FAKE_CLI_SCENARIO ",
      "LISTED_VARIABLE",
      ...denied,
    ].join(",");

    await run(MODELS.claude);
    await run(MODELS.pi);

    const allowed = new Set([
      "PATH",
      "HOME",
      "USER",
      "LOGNAME",
      "SHELL",
      "LANG",
      "LC_ALL",
      "TMPDIR",
      "TERM",
      "FAKE_CLI_RECORD",
      "FAKE_CLI_SCENARIO",
      "LISTED_VARIABLE",
      // Added to every process by macOS itself.
      "__CF_USER_TEXT_ENCODING",
    ]);
    assert.equal(invocations().length, 3);
    for (const { envKeys } of invocations()) {
      assert.deepEqual(
        envKeys.filter((key) => !allowed.has(key)),
        []
      );
      assert.ok(envKeys.includes("PATH"));
      assert.ok(envKeys.includes("LISTED_VARIABLE"));
    }
  });
});

describe("cli provider temp directory cleanup", () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = path.join(workDir, "tmp");
    mkdirSync(tempRoot);
    // os.tmpdir() reads TMPDIR on every call, so the provider works in here.
    process.env.TMPDIR = tempRoot;
    process.env.CLI_TIMEOUT_MS = "1500";
    process.env.CLI_KILL_GRACE_MS = "200";
  });

  function assertNothingLeft(): void {
    assert.deepEqual(readdirSync(tempRoot), []);
  }

  it("removes it after a successful run", async () => {
    await run(MODELS.claude);
    assert.equal(
      path.dirname(modelRun().cwd),
      realpathSync(tempRoot),
      "the run really used this root"
    );
    assertNothingLeft();
  });

  for (const scenario of ["failed", "bad_json", "exit_nonzero_success", "api_key_login"]) {
    it(`removes it after a failure (${scenario})`, async () => {
      process.env.FAKE_CLI_SCENARIO = scenario;
      await failureOf(run(MODELS.claude));
      assert.ok(invocations().length > 0);
      assertNothingLeft();
    });
  }

  it("removes it after a timeout", { timeout: 10_000 }, async () => {
    process.env.FAKE_CLI_SCENARIO = "hang_ignore_term";
    await assertFailure(run(MODELS.pi), "timeout");
    assertNothingLeft();
  });

  it("removes it after an abort", { timeout: 10_000 }, async () => {
    process.env.FAKE_CLI_SCENARIO = "hang";
    const controller = new AbortController();
    const pending = run(MODELS.pi, { signal: controller.signal });
    await untilReady();
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assertNothingLeft();
  });

  it("removes it after an abort that lands before any spawn", async () => {
    const controller = new AbortController();
    const pending = run(MODELS.claude, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assertNothingLeft();
  });

  it("removes it after a spawn error", async () => {
    process.env.CLI_PI_BIN = path.join(workDir, "missing");
    await assertFailure(run(MODELS.pi), "not_installed");
    writeFileSync(path.join(workDir, "not-executable"), "plain file");
    process.env.CLI_PI_BIN = path.join(workDir, "not-executable");
    const error = await assertFailure(run(MODELS.pi), "failed");
    assert.match(error.message, /could not start \(EACCES\)/);
    assertNothingLeft();
  });

  it("makes none for a refused configuration", async () => {
    await assertFailure(run("cli/codex/gpt-y"), "config");
    process.env.CLI_USAGE_LIMIT_PATTERNS = "(";
    await assertFailure(run(MODELS.pi), "config");
    assertNothingLeft();
  });
});

describe("cli provider guard", () => {
  for (const [name, value] of [
    ["unset", undefined],
    ["not exactly true", "1"],
  ] as const) {
    it(`is blocked when CLI_PROVIDERS_ENABLED is ${name}`, async () => {
      if (value === undefined) delete process.env.CLI_PROVIDERS_ENABLED;
      else process.env.CLI_PROVIDERS_ENABLED = value;
      await assertFailure(run(MODELS.claude), "blocked");
      assert.deepEqual(records(), []);
    });
  }

  for (const marker of ["NODE_ENV", "VERCEL_ENV", "RAILWAY_ENVIRONMENT"]) {
    it(`is blocked on a production-like deploy (${marker})`, async () => {
      Object.assign(process.env, { [marker]: "production" });
      await assertFailure(run(MODELS.pi), "blocked");
      assert.deepEqual(records(), []);
    });
  }
});

describe("cli provider login check", () => {
  for (const scenario of ["logged_out", "api_key_login"]) {
    it(`refuses claude when ${scenario}`, async () => {
      process.env.FAKE_CLI_SCENARIO = scenario;
      await assertFailure(run(MODELS.claude), "auth");
      assert.equal(invocations().length, 1, "model must not run");
    });
  }

  it("refuses claude when the status is not JSON", async () => {
    process.env.FAKE_CLI_SCENARIO = "auth_garbage";
    await assertFailure(run(MODELS.claude), "auth");
  });

  it("refuses claude when the status command fails, whatever it printed", async () => {
    process.env.FAKE_CLI_SCENARIO = "auth_exit_nonzero";
    await assertFailure(run(MODELS.claude), "auth");
    assert.equal(invocations().length, 1, "model must not run");
  });

  it("checks the documented status command", async () => {
    await run(MODELS.claude);
    assert.deepEqual(invocations()[0]!.argv, ["auth", "status"]);
  });

  /** A binary path of its own, so no other test has touched its cache entry. */
  function cachedLogin(): void {
    process.env.CLI_AUTH_CHECK_TTL_MS = "60000";
    const bin = path.join(workDir, "claude");
    symlinkSync(FAKE_CLI, bin);
    process.env.CLI_CLAUDE_BIN = bin;
  }

  function loginChecks(): Invocation[] {
    return invocations().filter((i) => i.argv[0] === "auth");
  }

  function modelRuns(): Invocation[] {
    return invocations().filter((i) => i.argv[0] !== "auth");
  }

  it("caches a passing check for CLI_AUTH_CHECK_TTL_MS", async () => {
    cachedLogin();
    await run(MODELS.claude);
    await run(MODELS.claude);
    assert.equal(loginChecks().length, 1);
  });

  it("shares one check between concurrent first calls", async () => {
    cachedLogin();
    process.env.FAKE_CLI_SCENARIO = "auth_slow";
    const replies = await Promise.all([
      run(MODELS.claude),
      run(MODELS.claude),
      run(MODELS.claude),
    ]);
    assert.deepEqual(
      replies.map((reply) => reply.content),
      ["claude says hi", "claude says hi", "claude says hi"]
    );
    assert.equal(loginChecks().length, 1);
    assert.equal(modelRuns().length, 3);
  });

  it("fails every caller of a shared check that fails, and caches nothing", async () => {
    cachedLogin();
    process.env.FAKE_CLI_SCENARIO = "api_key_login";
    const outcomes = await Promise.allSettled([
      run(MODELS.claude),
      run(MODELS.claude),
    ]);
    for (const outcome of outcomes) {
      assert.equal(outcome.status, "rejected");
      assert.equal(getCliErrorKind(outcome.reason), "auth");
    }
    assert.equal(loginChecks().length, 1);
    assert.equal(modelRuns().length, 0);

    process.env.FAKE_CLI_SCENARIO = "success";
    await run(MODELS.claude);
    assert.equal(loginChecks().length, 2, "the failed check was not reused");
  });

  it("checks again after a model run is rejected for auth", async () => {
    cachedLogin();
    await run(MODELS.claude);
    process.env.FAKE_CLI_SCENARIO = "api_401";
    await assertFailure(run(MODELS.claude), "auth");
    assert.equal(loginChecks().length, 1, "the pass was still cached here");
    process.env.FAKE_CLI_SCENARIO = "success";
    await run(MODELS.claude);
    assert.equal(loginChecks().length, 2);
  });

  it("does not fail a caller because the caller that started the check aborted", { timeout: 10_000 }, async () => {
    cachedLogin();
    process.env.FAKE_CLI_SCENARIO = "auth_slow";
    const controller = new AbortController();
    const starter = run(MODELS.claude, { signal: controller.signal });
    const waiter = run(MODELS.claude);
    await untilReady();
    controller.abort();
    await assert.rejects(starter, { name: "AbortError" });
    assert.equal((await waiter).content, "claude says hi");
    assert.equal(modelRuns().length, 1);
  });

  it("lets a waiting caller abort without stopping the shared check", { timeout: 10_000 }, async () => {
    cachedLogin();
    process.env.FAKE_CLI_SCENARIO = "auth_slow";
    const controller = new AbortController();
    const starter = run(MODELS.claude);
    const waiter = run(MODELS.claude, { signal: controller.signal });
    await untilReady();
    controller.abort();
    await assert.rejects(waiter, { name: "AbortError" });
    assert.equal((await starter).content, "claude says hi");
    assert.equal(loginChecks().length, 1);
    assert.equal(modelRuns().length, 1);
  });

  it("repeats the check once the TTL has passed", async () => {
    await run(MODELS.claude);
    await run(MODELS.claude);
    assert.equal(
      invocations().filter((i) => i.argv[0] === "auth").length,
      2
    );
  });

  it("does not run a login check for pi or cursor", async () => {
    await run(MODELS.pi);
    await run(MODELS.cursor);
    assert.equal(invocations().length, 2);
  });
});

describe("cli provider output", () => {
  it("reads claude text, usage, cache tokens and cost", async () => {
    assert.deepEqual(await run(MODELS.claude), {
      content: "claude says hi",
      usage: {
        promptTokens: 80,
        completionTokens: 20,
        totalTokens: 100,
        cachedPromptTokens: 30,
      },
      model: MODELS.claude,
      finishReason: "stop",
      costUsd: 0.0123,
    });
  });

  it("reads the last pi assistant message and ignores stderr warnings", async () => {
    assert.deepEqual(await run(MODELS.pi), {
      content: "pi says hi",
      usage: {
        promptTokens: 8,
        completionTokens: 2,
        totalTokens: 10,
        cachedPromptTokens: 3,
      },
      model: MODELS.pi,
      finishReason: "stop",
      costUsd: 0.5,
    });
  });

  it("reads cursor text and usage without inventing cost or cache counts", async () => {
    assert.deepEqual(await run(MODELS.cursor), {
      content: "cursor says hi",
      usage: { promptTokens: 5, completionTokens: 6, totalTokens: 11 },
      model: MODELS.cursor,
      finishReason: "stop",
    });
  });
});

describe("cli provider errors", () => {
  for (const [tool, model] of Object.entries(MODELS)) {
    it(`classifies a ${tool} usage limit`, async () => {
      process.env.FAKE_CLI_SCENARIO = "usage_limit";
      // The claude login check succeeds in this scenario.
      const error = await assertFailure(run(model), "usage_limit");
      assert.equal(isCliUsageLimitError(error), true);
      assert.equal(getCliErrorKind(error), "usage_limit");
    });

    it(`classifies a ${tool} structured failure without repeating its text`, async () => {
      process.env.FAKE_CLI_SCENARIO = "failed";
      const error = await assertFailure(run(model), "failed");
      assert.equal(isCliUsageLimitError(error), false);
    });

    it(`classifies unparseable ${tool} output`, async () => {
      process.env.FAKE_CLI_SCENARIO = "bad_json";
      await assertFailure(run(model), "bad_output");
    });

    it(`reports a missing ${tool} binary`, async () => {
      process.env[`CLI_${tool.toUpperCase()}_BIN`] = path.join(workDir, "no");
      await assertFailure(run(model), "not_installed");
    });
  }

  for (const [tool, model] of Object.entries(MODELS)) {
    it(`does not return ${tool} text from a run that exited nonzero`, async () => {
      process.env.FAKE_CLI_SCENARIO = "exit_nonzero_success";
      const error = await assertFailure(run(model), "failed");
      assert.match(error.message, /exit 1/);
    });

    it(`does not return ${tool} text from a run that was killed`, async () => {
      process.env.FAKE_CLI_SCENARIO = "killed_after_output";
      const error = await assertFailure(run(model), "failed");
      assert.match(error.message, /signal SIGKILL/);
    });

    it(`rejects truncated ${tool} output`, async () => {
      process.env.FAKE_CLI_SCENARIO = "truncated";
      await assertFailure(run(model), "bad_output");
    });
  }

  for (const tool of ["claude", "cursor"] as const) {
    it(`rejects a ${tool} result that is not a string`, async () => {
      process.env.FAKE_CLI_SCENARIO = "result_not_string";
      await assertFailure(run(MODELS[tool]), "bad_output");
    });
  }

  for (const [scenario, kind] of [
    ["stale_then_truncated", "bad_output"],
    ["malformed_line", "bad_output"],
    ["no_completion", "bad_output"],
    ["will_retry", "bad_output"],
    ["aborted_settled", "failed"],
    ["success_then_error", "failed"],
  ] as const) {
    it(`never returns an earlier pi message when the stream is ${scenario}`, async () => {
      process.env.FAKE_CLI_SCENARIO = scenario;
      await assertFailure(run(MODELS.pi), kind);
    });
  }

  it("accepts a pi run that failed, retried and then completed", async () => {
    process.env.FAKE_CLI_SCENARIO = "retry_then_success";
    assert.equal((await run(MODELS.pi)).content, "pi says hi");
  });

  it("classifies a usage limit ahead of the timeout that followed it", { timeout: 10_000 }, async () => {
    process.env.CLI_TIMEOUT_MS = "1500";
    process.env.CLI_KILL_GRACE_MS = "200";
    process.env.FAKE_CLI_SCENARIO = "hang_after_limit";
    await assertFailure(run(MODELS.pi), "usage_limit");
    assert.equal(isAlive(modelRun().pid), false);
  });

  it("classifies a claude 401 as auth", async () => {
    process.env.FAKE_CLI_SCENARIO = "api_401";
    await assertFailure(run(MODELS.claude), "auth");
  });

  it("classifies an empty reply and a truncated reply as bad_output", async () => {
    process.env.FAKE_CLI_SCENARIO = "empty";
    await assertFailure(run(MODELS.claude), "bad_output");
    process.env.FAKE_CLI_SCENARIO = "length";
    await assertFailure(run(MODELS.pi), "bad_output");
  });

  it("does not read a usage limit out of an echoed prompt", async () => {
    process.env.FAKE_CLI_SCENARIO = "crash_after_echo";
    await assertFailure(run(MODELS.pi), "failed");
  });

  it("classifies a plain-text usage limit", async () => {
    process.env.FAKE_CLI_SCENARIO = "plain_text_limit";
    await assertFailure(run(MODELS.cursor), "usage_limit");
  });

  it("takes usage-limit patterns from CLI_USAGE_LIMIT_PATTERNS", async () => {
    process.env.FAKE_CLI_SCENARIO = "custom_limit";
    await assertFailure(run(MODELS.pi), "failed");
    process.env.CLI_USAGE_LIMIT_PATTERNS = "nothing, ration .* exhausted|ration exhausted";
    await assertFailure(run(MODELS.pi), "usage_limit");
  });

  for (const patterns of ["quota,(UNCLOSED_SECRET", "[", " , "]) {
    it(`refuses invalid CLI_USAGE_LIMIT_PATTERNS ${JSON.stringify(patterns)} before anything is spawned`, async () => {
      process.env.CLI_USAGE_LIMIT_PATTERNS = patterns;
      for (const scenario of ["success", "failed"]) {
        process.env.FAKE_CLI_SCENARIO = scenario;
        const error = await assertFailure(run(MODELS.pi), "config");
        assert.equal(
          error.message,
          "CLI provider: CLI_USAGE_LIMIT_PATTERNS must be a comma-separated list of valid regular expressions"
        );
      }
      assert.deepEqual(records(), []);
    });
  }

  for (const phrase of [
    "hit your session limit",
    "usage limit",
    "out of usage",
    "rate limit",
    "quota",
  ]) {
    it(`treats "${phrase}" as a usage limit by default`, async () => {
      process.env.CLI_USAGE_LIMIT_PATTERNS = "";
      process.env.FAKE_CLI_SCENARIO = "custom_limit";
      const bin = path.join(workDir, "phrase.sh");
      writeFileSync(bin, `#!/bin/sh\necho 'Error: ${phrase}' >&2\nexit 1\n`, {
        mode: 0o755,
      });
      process.env.CLI_PI_BIN = bin;
      await assertFailure(run(MODELS.pi), "usage_limit");
    });
  }

  it("describes a flag error without repeating the CLI's words", async () => {
    process.env.FAKE_CLI_SCENARIO = "flag_error";
    const error = await assertFailure(run(MODELS.pi), "failed");
    assert.match(error.message, /rejected a command-line option/);
    assert.doesNotMatch(error.message, /nope/);
  });

  it("never copies other stderr into the message", async () => {
    process.env.FAKE_CLI_SCENARIO = "stderr_content";
    const error = await assertFailure(
      callCli([{ role: "user", content: "PRIVATE_DRAFT" }], SYSTEM, {
        model: MODELS.cursor,
      }),
      "failed"
    );
    assert.doesNotMatch(error.message, /crash while reading/);
  });

  it("returns undefined kind for other errors", () => {
    assert.equal(getCliErrorKind(new Error("usage limit")), undefined);
    assert.equal(isCliUsageLimitError(undefined), false);
  });
});

describe("cli provider keeps prompt text out of errors and logs", () => {
  const MARKER = "LEAKMARK7f3a";
  const LEAK_SYSTEM = `${MARKER} system line`;
  const LEAK_MESSAGES = [
    { role: "user" as const, content: `${MARKER} first line\n${MARKER} second` },
  ];
  const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug"] as const;

  /** Run `work` and return what it threw plus everything written to console. */
  async function capture(
    work: () => Promise<unknown>
  ): Promise<{ error: unknown; logged: string }> {
    const logged: string[] = [];
    const original = CONSOLE_METHODS.map((name) => console[name]);
    for (const name of CONSOLE_METHODS) {
      console[name] = (...args: unknown[]) => {
        logged.push(args.map((arg) => inspect(arg, { depth: null })).join(" "));
      };
    }
    try {
      await work();
    } catch (error) {
      return { error, logged: logged.join("\n") };
    } finally {
      CONSOLE_METHODS.forEach((name, index) => {
        console[name] = original[index]!;
      });
    }
    assert.fail("expected the run to fail");
  }

  /** Every string reachable from the error: message, stack, cause, properties. */
  function errorText(error: unknown): string {
    assert.ok(error instanceof Error, String(error));
    const own = Object.getOwnPropertyNames(error).map((name) =>
      inspect(Reflect.get(error, name), { depth: null, showHidden: true })
    );
    return [
      String(error),
      error.message,
      error.stack ?? "",
      inspect(error.cause, { depth: null, showHidden: true }),
      inspect(error, { depth: null, showHidden: true, getters: true }),
      ...own,
    ].join("\n");
  }

  const FAILURE_MODES: Array<[keyof typeof MODELS, string]> = [
    ["claude", "usage_limit"],
    ["claude", "api_401"],
    ["claude", "failed"],
    ["claude", "bad_json"],
    ["pi", "usage_limit"],
    ["pi", "failed"],
    ["pi", "crash_after_echo"],
    ["pi", "bad_json"],
    ["cursor", "usage_limit"],
    ["cursor", "failed"],
    ["cursor", "bad_json"],
    ["cursor", "plain_text_limit"],
    ["cursor", "stderr_content"],
    ["pi", "flag_error"],
    ["pi", "custom_limit"],
    ["pi", "hang"],
  ];

  beforeEach(() => {
    process.env.FAKE_CLI_LEAK = "1";
    process.env.CLI_TIMEOUT_MS = "1500";
    process.env.CLI_KILL_GRACE_MS = "200";
  });

  for (const [tool, scenario] of FAILURE_MODES) {
    it(`${tool} ${scenario}: echoed prompt text stays inside the provider`, { timeout: 10_000 }, async () => {
      process.env.FAKE_CLI_SCENARIO = scenario;
      const direct = await capture(() =>
        callCli(LEAK_MESSAGES, LEAK_SYSTEM, { model: MODELS[tool] })
      );
      // The fake really did see and echo the marker.
      assert.match(modelRun().stdin, new RegExp(MARKER));
      assert.ok(direct.error instanceof CliProviderError, String(direct.error));
      assert.doesNotMatch(errorText(direct.error), new RegExp(MARKER));
      assert.doesNotMatch(direct.logged, new RegExp(MARKER));

      const viaChat = await capture(() =>
        chat(LEAK_MESSAGES, LEAK_SYSTEM, { model: MODELS[tool] })
      );
      assert.ok(viaChat.error instanceof CliProviderError, String(viaChat.error));
      assert.doesNotMatch(errorText(viaChat.error), new RegExp(MARKER));
      assert.doesNotMatch(viaChat.logged, new RegExp(MARKER));
      assert.match(viaChat.logged, /cli failed:/, "chat() logged the failure");
    });
  }
});

describe("cli provider timeout and abort", () => {
  beforeEach(() => {
    process.env.CLI_TIMEOUT_MS = "1500";
    process.env.CLI_KILL_GRACE_MS = "200";
  });

  function signals() {
    return records().filter((r) => r.signal === "SIGTERM");
  }

  async function assertKilled(scenario: string): Promise<void> {
    process.env.FAKE_CLI_SCENARIO = scenario;
    await assertFailure(run(MODELS.pi), "timeout");
    const { pid, cwd } = modelRun();
    assert.equal(signals().length, 1, "SIGTERM is sent first");
    assert.equal(isAlive(pid), false);
    assert.equal(existsSync(cwd), false);
  }

  it("sends SIGTERM on timeout", { timeout: 10_000 }, async () => {
    await assertKilled("hang");
  });

  it("sends SIGKILL after the grace period", { timeout: 10_000 }, async () => {
    await assertKilled("hang_ignore_term");
  });

  for (const scenario of [
    "hang_with_grandchild",
    "hang_with_stubborn_grandchild",
  ]) {
    it(`kills the CLI's own child on timeout (${scenario})`, { timeout: 10_000 }, async () => {
      await assertKilled(scenario);
      await assertDead(grandchildPid(), "grandchild");
    });

    it(`kills the CLI's own child on abort (${scenario})`, { timeout: 10_000 }, async () => {
      process.env.CLI_TIMEOUT_MS = "8000";
      process.env.FAKE_CLI_SCENARIO = scenario;
      const controller = new AbortController();
      const pending = run(MODELS.pi, { signal: controller.signal });
      await untilReady();
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
      const { pid, cwd } = modelRun();
      assert.equal(isAlive(pid), false);
      await assertDead(grandchildPid(), "grandchild");
      assert.equal(existsSync(cwd), false);
    });
  }

  it("kills the run when the caller aborts", { timeout: 10_000 }, async () => {
    process.env.CLI_TIMEOUT_MS = "8000";
    process.env.FAKE_CLI_SCENARIO = "hang";
    const controller = new AbortController();
    const pending = run(MODELS.pi, { signal: controller.signal });
    await untilReady();
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(isAlive(modelRun().pid), false);
  });

  for (const tool of ["claude", "pi"] as const) {
    it(`spawns nothing for ${tool} when aborted while the temp directory is being made`, async () => {
      const controller = new AbortController();
      const pending = run(MODELS[tool], { signal: controller.signal });
      // callCli is now suspended on mkdtemp, before any abort listener exists.
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
      assert.deepEqual(records(), []);
    });
  }

  it("does not start the model run when aborted during the login check", { timeout: 10_000 }, async () => {
    process.env.FAKE_CLI_SCENARIO = "auth_slow";
    const controller = new AbortController();
    const pending = run(MODELS.claude, { signal: controller.signal });
    await untilReady();
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.deepEqual(
      invocations().map((i) => i.argv),
      [["auth", "status"]]
    );
    assert.equal(isAlive(invocations()[0]!.pid), false);
  });

  it("does not start when the caller has already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(run(MODELS.pi, { signal: controller.signal }), {
      name: "AbortError",
    });
    assert.deepEqual(records(), []);
  });

  it("applies CLI_AUTH_CHECK_TIMEOUT_MS to the login check", { timeout: 10_000 }, async () => {
    process.env.CLI_AUTH_CHECK_TIMEOUT_MS = "200";
    const bin = path.join(workDir, "slow.sh");
    writeFileSync(bin, "#!/bin/sh\nexec sleep 20\n", { mode: 0o755 });
    process.env.CLI_CLAUDE_BIN = bin;
    await assertFailure(run(MODELS.claude), "timeout");
  });
});

describe("chat() with a cli model", () => {
  it("returns the cli response", async () => {
    const response = await chat(MESSAGES, SYSTEM, { model: MODELS.claude });
    assert.equal(response.content, "claude says hi");
    assert.equal(response.costUsd, 0.0123);
  });

  it("is bounded by CLI_TIMEOUT_MS, not LLM_TIMEOUT_MS", async () => {
    process.env.LLM_TIMEOUT_MS = "1";
    const response = await chat(MESSAGES, SYSTEM, { model: MODELS.pi });
    assert.equal(response.content, "pi says hi");
  });

  it("surfaces the cli timeout kind", { timeout: 10_000 }, async () => {
    process.env.CLI_TIMEOUT_MS = "1500";
    process.env.CLI_KILL_GRACE_MS = "200";
    process.env.FAKE_CLI_SCENARIO = "hang_ignore_term";
    await assertFailure(
      chat(MESSAGES, SYSTEM, { model: MODELS.pi }),
      "timeout"
    );
  });

  it("defaults the run timeout to ten minutes and leaves room above it", () => {
    assert.ok(getCliCallDeadlineMs() > 600_000);
  });
});

describe("Anthropic prompt caching", () => {
  function client(
    capture: (body: Record<string, unknown>) => void,
    usage: Record<string, number> = {}
  ) {
    return {
      messages: {
        create: async (body: Record<string, unknown>) => {
          capture(body);
          return {
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 10, output_tokens: 5, ...usage },
            stop_reason: "end_turn",
          };
        },
      },
    } as unknown as Anthropic;
  }

  async function systemSent(systemPrompt = SYSTEM): Promise<unknown> {
    let body: Record<string, unknown> = {};
    await callAnthropic(MESSAGES, systemPrompt, {
      model: "claude-sonnet-4-6",
      anthropicClient: client((b) => {
        body = b;
      }),
    });
    return body.system;
  }

  it("marks the system prompt cacheable by default", async () => {
    delete process.env.ANTHROPIC_PROMPT_CACHE_ENABLED;
    assert.deepEqual(await systemSent(), [
      { type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } },
    ]);
  });

  it("sends a plain system string when disabled", async () => {
    process.env.ANTHROPIC_PROMPT_CACHE_ENABLED = "false";
    assert.equal(await systemSent(), SYSTEM);
  });

  it("does not mark an empty system prompt", async () => {
    assert.equal(await systemSent(""), "");
  });

  it("counts cache tokens as prompt tokens and reports cache reads", async () => {
    const response = await callAnthropic(MESSAGES, SYSTEM, {
      model: "claude-sonnet-4-6",
      anthropicClient: client(() => {}, {
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 20,
      }),
    });
    assert.deepEqual(response.usage, {
      promptTokens: 130,
      completionTokens: 5,
      totalTokens: 135,
      cachedPromptTokens: 100,
    });
  });
});
