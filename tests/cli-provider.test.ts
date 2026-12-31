import {
  describe,
  it,
  beforeEach,
  afterEach,
  type TestContext,
} from "node:test";
import assert from "node:assert/strict";
import { constants as bufferConstants } from "node:buffer";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import {
  callCli,
  CliProviderError,
  getCliErrorKind,
  getCliMaxOutputBytes,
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
import {
  invocations,
  isAlive,
  loginChecks,
  modelRuns,
  records,
  setLeak,
  setLockTempRoot,
  setPlantBin,
  setRepoint,
  setSay,
  setScenario,
  setUpFakeCli,
  tearDownFakeCli,
  untilRecorded,
  writeFakeCliLauncher,
  writePiHome,
  type FakeCliInvocation,
} from "./helpers/fake-cli";

const DEFAULT_FIXED_PROMPT =
  "Follow the instructions in the <system> block of the input and reply with the requested output only.";
const SYSTEM = "PRIVATE_SYSTEM prompt";
const USER = "PRIVATE_USER asks about quota";
const MESSAGES = [{ role: "user" as const, content: USER }];

let originalEnv: NodeJS.ProcessEnv;
let workDir: string;
/** Launcher for the fake CLI; see tests/helpers/fake-cli.ts. */
let fakeBin: string;
/** HOME of every call: an invented Pi subscription login and nothing else. */
let home: string;

beforeEach(() => {
  originalEnv = { ...process.env };
  ({ workDir, bin: fakeBin } = setUpFakeCli());
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("CLI_")) delete process.env[key];
  }
  home = path.join(workDir, "home");
  writePiHome(home, {
    auth: { "openai-codex": { type: "oauth", access: "PRIVATE_token" } },
  });
  Object.assign(process.env, {
    HOME: home,
    CLI_PROVIDERS_ENABLED: "true",
    CLI_CLAUDE_BIN: fakeBin,
    CLI_PI_BIN: fakeBin,
    CLI_CURSOR_BIN: fakeBin,
  });
});

afterEach(() => {
  tearDownFakeCli();
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

/** The last invocation that was a model run rather than a login check. */
function modelRun(): FakeCliInvocation {
  const run = modelRuns().at(-1);
  assert.ok(run, "expected a model run");
  return run;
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

function untilReady(): Promise<void> {
  return untilRecorded("ready");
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

/**
 * A signal that reads as aborted from the moment something exists in
 * `tempRoot`. The provider looks at `aborted` right after making its temporary
 * directory and before it starts anything, so this cancels exactly there,
 * which no timer in a test could be relied on to hit.
 */
function abortedOnceTempDirExists(tempRoot: string): {
  signal: AbortSignal;
  sawDirectory: () => boolean;
} {
  const { signal } = new AbortController();
  let seen = false;
  Object.defineProperty(signal, "aborted", {
    get: () => (seen ||= readdirSync(tempRoot).length > 0),
  });
  return { signal, sawDirectory: () => seen };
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
    process.env.CLI_CODEX_BIN = fakeBin;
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

  for (const model of [
    "cli/pi/anthropic/claude-sonnet-4-6",
    "cli/pi/openrouter/openai/gpt-x",
    "cli/pi/openai/gpt-x",
    "cli/pi/OPENAI-CODEX/gpt-x",
  ]) {
    it(`refuses the pi provider of ${model} unless it is listed as a subscription provider`, async () => {
      const error = await assertFailure(run(model), "config");
      assert.equal(
        error.message,
        "CLI provider: this pi provider is not listed in CLI_PI_SUBSCRIPTION_PROVIDERS, so it may bill an API key"
      );
      assert.throws(() => parseCliModel(model), CliProviderError);
      assert.deepEqual(records(), []);
    });
  }

  it("runs pi on a provider added to CLI_PI_SUBSCRIPTION_PROVIDERS", async () => {
    process.env.CLI_PI_SUBSCRIPTION_PROVIDERS = "openai-codex, github-copilot";
    // Listing a provider is not enough: pi must hold a subscription login for it.
    writePiHome(home, {
      auth: {
        "openai-codex": { type: "oauth" },
        "github-copilot": { type: "oauth" },
      },
    });
    const reply = await run("cli/pi/github-copilot/gpt-x");
    assert.equal(reply.content, "pi says hi");
    const { argv } = modelRun();
    assert.equal(argv[argv.indexOf("--model") + 1], "github-copilot/gpt-x");
    assert.equal((await run(MODELS.pi)).content, "pi says hi");
  });

  it("replaces the default pi list instead of adding to it", async () => {
    process.env.CLI_PI_SUBSCRIPTION_PROVIDERS = "github-copilot";
    await assertFailure(run(MODELS.pi), "config");
    assert.deepEqual(records(), []);
  });

  it("accepts the punctuation real model names use", () => {
    for (const name of ["opus[1m]", "claude-sonnet-4.5", "gpt-5.4:max", "auto"]) {
      assert.equal(parseCliModel(`cli/claude/${name}`).model, name);
    }
    assert.equal(
      parseCliModel("cli/pi/openai-codex/vendor/model_v2@beta").model,
      "openai-codex/vendor/model_v2@beta"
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

describe("cli provider prompt delivery failures", () => {
  // Far larger than a pipe buffer, so a CLI that never reads cannot receive it.
  const LARGE_MESSAGES = [
    { role: "user" as const, content: `PRIVATE_USER ${"p".repeat(4 << 20)}` },
  ];

  for (const [tool, model] of Object.entries(MODELS)) {
    it(`rejects a ${tool} success printed by a run that closed stdin before the prompt arrived`, async () => {
      setScenario("stdin_closed_early");
      const error = await assertFailure(
        callCli(LARGE_MESSAGES, SYSTEM, { model }),
        "failed"
      );
      assert.match(error.message, /did not take the whole prompt/);
      assert.equal(modelRun().stdin, "", "the fake never read the prompt");
    });
  }

  it("delivers a prompt larger than a pipe buffer to a CLI that reads it", async () => {
    // Claude, because Pi's stream repeats the prompt and would pass the output limit.
    const reply = await callCli(LARGE_MESSAGES, SYSTEM, { model: MODELS.claude });
    assert.equal(reply.content, "claude says hi");
    assert.ok(modelRun().stdin.length > 4 << 20);
  });
});

describe("cli provider output limit", () => {
  beforeEach(() => {
    process.env.CLI_MAX_OUTPUT_BYTES = "65536";
    process.env.CLI_TIMEOUT_MS = "8000";
    process.env.CLI_KILL_GRACE_MS = "200";
  });

  for (const scenario of ["oversized_success", "oversized_stderr"]) {
    it(`rejects a run whose output passed CLI_MAX_OUTPUT_BYTES (${scenario})`, { timeout: 10_000 }, async () => {
      setScenario(scenario);
      const error = await assertFailure(run(MODELS.claude), "bad_output");
      assert.match(error.message, /more than 65536 bytes of output/);
    });
  }

  it("accepts the same output under a larger limit", async () => {
    process.env.CLI_MAX_OUTPUT_BYTES = String(4 << 20);
    setScenario("oversized_success");
    assert.equal((await run(MODELS.claude)).content.length, 1 << 20);
  });

  it("never allows more output than one string can hold, whatever the setting says", () => {
    process.env.CLI_MAX_OUTPUT_BYTES = String(Number.MAX_SAFE_INTEGER);
    assert.equal(getCliMaxOutputBytes(), bufferConstants.MAX_STRING_LENGTH);
    process.env.CLI_MAX_OUTPUT_BYTES = "65536";
    assert.equal(getCliMaxOutputBytes(), 65_536);
    delete process.env.CLI_MAX_OUTPUT_BYTES;
    assert.equal(getCliMaxOutputBytes(), 8_388_608);
  });

  it("kills a CLI that prints without end, well before the run timeout", { timeout: 10_000 }, async () => {
    setScenario("flood_hang");
    const startedAt = Date.now();
    await assertFailure(run(MODELS.pi), "bad_output");
    assert.ok(Date.now() - startedAt < 6_000, "not left to the timeout");
    assert.equal(isAlive(modelRun().pid), false);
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
    setScenario("bad_json");
    await assertFailure(run(MODELS.claude), "bad_output");
    for (const invocation of invocations()) {
      assert.equal(existsSync(invocation.cwd), false);
    }
  });

  it("passes only the fixed list of environment variables, never credentials", async () => {
    const credentials = [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "AWS_BEARER_TOKEN_BEDROCK",
      "CLAUDE_CODE_USE_BEDROCK",
      "CODEX_HOME",
      "CURSOR_API_KEY",
      "GITHUB_TOKEN",
      "OPENAI_API_KEY",
    ];
    for (const key of credentials) process.env[key] = "secret";
    process.env.UNLISTED_VARIABLE = "x";

    await run(MODELS.claude);
    await run(MODELS.pi);
    await run(MODELS.cursor);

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
      // Added to every process by macOS itself.
      "__CF_USER_TEXT_ENCODING",
    ]);
    assert.equal(invocations().length, 4);
    for (const { envKeys } of invocations()) {
      assert.deepEqual(
        envKeys.filter((key) => !allowed.has(key)),
        []
      );
      assert.ok(envKeys.includes("PATH"));
    }
  });

  for (const value of ["GITHUB_TOKEN,AWS_BEARER_TOKEN_BEDROCK", "LANGUAGE", ""]) {
    it(`refuses to run while CLI_ENV_PASSTHROUGH is set (${JSON.stringify(value)})`, async () => {
      process.env.GITHUB_TOKEN = "secret";
      process.env.AWS_BEARER_TOKEN_BEDROCK = "secret";
      process.env.CLI_ENV_PASSTHROUGH = value;
      for (const model of Object.values(MODELS)) {
        const error = await assertFailure(run(model), "config");
        assert.equal(
          error.message,
          "CLI provider: CLI_ENV_PASSTHROUGH is no longer supported; remove it (the CLI gets a fixed list of environment variables)"
        );
      }
      assert.deepEqual(records(), []);
    });
  }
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
      setScenario(scenario);
      await failureOf(run(MODELS.claude));
      assert.ok(invocations().length > 0);
      assertNothingLeft();
    });
  }

  it("removes it after a timeout", { timeout: 10_000 }, async () => {
    setScenario("hang_ignore_term");
    await assertFailure(run(MODELS.pi), "timeout");
    assertNothingLeft();
  });

  it("removes it after an abort", { timeout: 10_000 }, async () => {
    setScenario("hang");
    const controller = new AbortController();
    const pending = run(MODELS.pi, { signal: controller.signal });
    await untilReady();
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assertNothingLeft();
  });

  for (const tool of ["claude", "pi", "cursor"] as const) {
    it(`removes it after an abort that lands once it exists, before any spawn (${tool})`, async () => {
      const { signal, sawDirectory } = abortedOnceTempDirExists(tempRoot);
      await assert.rejects(run(MODELS[tool], { signal }), { name: "AbortError" });
      assert.equal(sawDirectory(), true, "the directory existed when the abort landed");
      assert.deepEqual(records(), [], "nothing was spawned");
      assertNothingLeft();
    });
  }

  it("makes none when the abort lands before it is made", async () => {
    const controller = new AbortController();
    const pending = run(MODELS.claude, { signal: controller.signal });
    // callCli is suspended on looking up its binary, ahead of the directory.
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.deepEqual(records(), []);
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

  for (const [scenario, model] of [
    ["success", MODELS.claude],
    ["success", MODELS.pi],
    ["failed", MODELS.cursor],
    ["usage_limit", MODELS.claude],
  ] as const) {
    it(`fails with a fixed error when it cannot be removed (${scenario}, ${model})`, async () => {
      setScenario(scenario);
      setLockTempRoot(true);
      try {
        const error = await assertFailure(run(model), "failed");
        assert.equal(
          error.message,
          `CLI provider (${model.split("/")[1]}): could not remove its temporary directory`
        );
        assert.equal(inspect(error, { depth: 5 }).includes(tempRoot), false);
        assert.equal(error.cause, undefined, "no system error travels with it");
        assert.equal(readdirSync(tempRoot).length, 1, "it really was left behind");
      } finally {
        chmodSync(tempRoot, 0o755);
      }
    });
  }

  it("fails with the same fixed error through chat()", async () => {
    setLockTempRoot(true);
    try {
      await assert.rejects(
        chat(MESSAGES, SYSTEM, { model: MODELS.claude }),
        (error: unknown) =>
          getCliErrorKind(error) === "failed" &&
          error instanceof Error &&
          error.message ===
            "CLI provider (claude): could not remove its temporary directory"
      );
    } finally {
      chmodSync(tempRoot, 0o755);
    }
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

describe("cli provider hosted and CI machines", () => {
  const BUILT_IN_MARKERS = [
    "CI",
    "GITHUB_ACTIONS",
    "VERCEL",
    "VERCEL_ENV",
    "RAILWAY_ENVIRONMENT",
    "RAILWAY_PROJECT_ID",
    "RENDER",
    "FLY_APP_NAME",
    "K_SERVICE",
    "AWS_LAMBDA_FUNCTION_NAME",
    "DYNO",
    "NETLIFY",
    "CODESPACES",
  ];
  const refusal = (marker: string): string =>
    `CLI provider: refused on a hosted or CI machine (${marker} is set); it runs on the owner's own machine only`;

  for (const marker of BUILT_IN_MARKERS) {
    it(`refuses to run where ${marker} is set, before anything is spawned`, async () => {
      // Not "production": that value has its own, older guard.
      process.env[marker] = "PRIVATE_value";
      for (const model of Object.values(MODELS)) {
        const error = await assertFailure(run(model), "config");
        assert.equal(error.message, refusal(marker));
      }
      assert.deepEqual(records(), []);
    });
  }

  it("refuses for any value that is not empty, false and 0 included", async () => {
    for (const value of ["true", "1", "false", "0", " "]) {
      process.env.CI = value;
      await assertFailure(run(MODELS.pi), "config");
    }
    assert.deepEqual(records(), []);
  });

  it("runs where a marker is set to the empty string", async () => {
    for (const marker of BUILT_IN_MARKERS) process.env[marker] = "";
    assert.equal((await run(MODELS.pi)).content, "pi says hi");
  });

  it("refuses for a name added in CLI_EXTRA_HOSTED_ENV_MARKERS", async () => {
    process.env.MY_HOST_MARKER = "1";
    assert.equal((await run(MODELS.pi)).content, "pi says hi");
    process.env.CLI_EXTRA_HOSTED_ENV_MARKERS = " OTHER_MARKER , MY_HOST_MARKER,";
    const error = await assertFailure(run(MODELS.pi), "config");
    assert.equal(error.message, refusal("MY_HOST_MARKER"));
    assert.equal(modelRuns().length, 1, "only the run before the marker was listed");
  });

  it("cannot remove a built-in marker through CLI_EXTRA_HOSTED_ENV_MARKERS", async () => {
    for (const value of ["", "-CI", "!CI", "MY_HOST_MARKER"]) {
      process.env.CLI_EXTRA_HOSTED_ENV_MARKERS = value;
      process.env.CI = "true";
      await assertFailure(run(MODELS.pi), "config");
    }
    assert.deepEqual(records(), []);
  });

  it("is refused through chat() as well", async () => {
    process.env.GITHUB_ACTIONS = "true";
    await assert.rejects(
      chat(MESSAGES, SYSTEM, { model: MODELS.claude }),
      (error: unknown) => getCliErrorKind(error) === "config"
    );
    assert.deepEqual(records(), []);
  });
});

describe("cli provider pi subscription login", () => {
  const refusal = (provider: string): string =>
    `CLI provider (pi): cannot confirm a subscription login for the pi provider ${provider}; sign in with pi's /login on a subscription, and keep apiKey and baseUrl for it out of pi's models.json`;

  /** A new HOME holding only the given Pi files. */
  function useHome(files: { auth?: unknown; models?: unknown }): void {
    const other = path.join(workDir, "other-home");
    mkdirSync(other);
    writePiHome(other, files);
    process.env.HOME = other;
  }

  async function assertRefused(model = MODELS.pi, provider = "openai-codex"): Promise<void> {
    const error = await assertFailure(run(model), "config");
    assert.equal(error.message, refusal(provider));
    assert.deepEqual(records(), [], "nothing was spawned");
  }

  it("runs pi when its credential file holds an oauth login for the provider", async () => {
    assert.equal((await run(MODELS.pi)).content, "pi says hi");
    assert.equal(modelRun().home, home);
  });

  for (const [name, auth] of [
    ["an api_key entry", { "openai-codex": { type: "api_key", key: "PRIVATE_key" } }],
    ["no entry for the provider", { anthropic: { type: "oauth", access: "PRIVATE_token" } }],
    ["an entry without a type", { "openai-codex": { access: "PRIVATE_token" } }],
    ["a type in another spelling", { "openai-codex": { type: "OAuth" } }],
    ["a type that is not a string", { "openai-codex": { type: ["oauth"] } }],
    ["an entry that is not an object", { "openai-codex": "oauth" }],
    ["a file that is a list", [{ "openai-codex": { type: "oauth" } }]],
    ["a file that is not JSON", '{ "openai-codex": { "type": "oauth" }, PRIVATE_broken'],
    ["an empty file", ""],
  ] as const) {
    it(`refuses pi with ${name} in its credential file, before anything is spawned`, async () => {
      useHome({ auth });
      await assertRefused();
    });
  }

  it("refuses pi without a credential file, before anything is spawned", async () => {
    useHome({});
    await assertRefused();
    process.env.HOME = path.join(workDir, "no-such-home");
    await assertRefused();
  });

  it("refuses pi when HOME is not set, before anything is spawned", async () => {
    delete process.env.HOME;
    await assertRefused();
  });

  const OAUTH = { "openai-codex": { type: "oauth", access: "PRIVATE_token" } };

  for (const [name, models] of [
    ["an apiKey", { providers: { "openai-codex": { apiKey: "PRIVATE_key" } } }],
    ["a baseUrl", { providers: { "openai-codex": { baseUrl: "https://PRIVATE_proxy.example/v1" } } }],
    ["an apiKey that is null", { providers: { "openai-codex": { apiKey: null } } }],
    ["an empty baseUrl", { providers: { "openai-codex": { baseUrl: "" } } }],
  ] as const) {
    it(`refuses pi when models.json gives the provider ${name}, before anything is spawned`, async () => {
      useHome({ auth: OAUTH, models });
      await assertRefused();
    });
  }

  for (const [name, models] of [
    ["is not JSON", '{ "providers": { PRIVATE_broken'],
    ["is empty", ""],
    ["is a list", [{ providers: {} }]],
    ["has providers that is not an object", { providers: "PRIVATE_text" }],
    ["has an entry for the provider that is not an object", { providers: { "openai-codex": "PRIVATE_text" } }],
  ] as const) {
    it(`refuses pi when models.json ${name}, before anything is spawned`, async () => {
      useHome({ auth: OAUTH, models });
      await assertRefused();
    });
  }

  for (const [name, models] of [
    ["has no providers", { $schema: "https://example.invalid/models.schema.json" }],
    ["only gives another provider a key", { providers: { ollama: { baseUrl: "http://localhost:11434/v1", apiKey: "ollama" } } }],
    ["only overrides the provider's models", { providers: { "openai-codex": { modelOverrides: { "gpt-x": { name: "X" } } } } }],
  ] as const) {
    it(`runs pi when models.json ${name}`, async () => {
      useHome({ auth: OAUTH, models });
      assert.equal((await run(MODELS.pi)).content, "pi says hi");
    });
  }

  it("checks each listed provider by its own entry", async () => {
    process.env.CLI_PI_SUBSCRIPTION_PROVIDERS = "openai-codex,anthropic";
    useHome({
      auth: { ...OAUTH, anthropic: { type: "api_key", key: "PRIVATE_key" } },
    });
    await assertRefused("cli/pi/anthropic/claude-x", "anthropic");
    assert.equal((await run(MODELS.pi)).content, "pi says hi");
  });

  it("does not take a property every object has for a provider's entry", async () => {
    process.env.CLI_PI_SUBSCRIPTION_PROVIDERS = "constructor,toString";
    await assertRefused("cli/pi/constructor/x", "constructor");
    await assertRefused("cli/pi/toString/x", "toString");
  });

  it("reads the credential file of the HOME the call runs in", async () => {
    useHome({ auth: { "openai-codex": { type: "api_key", key: "PRIVATE_key" } } });
    await assertRefused();
    process.env.HOME = home;
    assert.equal((await run(MODELS.pi)).content, "pi says hi");
  });

  it("is refused through chat() as well", async () => {
    useHome({});
    await assert.rejects(
      chat(MESSAGES, SYSTEM, { model: MODELS.pi }),
      (error: unknown) => getCliErrorKind(error) === "config"
    );
    assert.deepEqual(records(), []);
  });

  it("asks nothing of pi's files for claude or cursor", async () => {
    useHome({});
    assert.equal((await run(MODELS.claude)).content, "claude says hi");
    assert.equal((await run(MODELS.cursor)).content, "cursor says hi");
  });
});

describe("cli provider process listing binary", () => {
  for (const value of ["ps", "./ps", "bin/ps", "../bin/ps"]) {
    it(`refuses the relative CLI_PS_BIN ${JSON.stringify(value)} before anything is spawned`, async () => {
      process.env.CLI_PS_BIN = value;
      for (const model of Object.values(MODELS)) {
        const error = await assertFailure(run(model), "config");
        assert.equal(
          error.message,
          "CLI provider: CLI_PS_BIN must be an absolute path"
        );
      }
      assert.deepEqual(records(), []);
    });
  }

  it("lists processes with the binary named in CLI_PS_BIN", { timeout: 10_000 }, async () => {
    const marker = path.join(workDir, "listing-ran");
    const listing = path.join(workDir, "listing.sh");
    writeFileSync(listing, `#!/bin/sh\necho ran > ${marker}\nexec /bin/ps "$@"\n`, {
      mode: 0o755,
    });
    process.env.CLI_PS_BIN = listing;
    process.env.CLI_TIMEOUT_MS = "1500";
    process.env.CLI_KILL_GRACE_MS = "200";
    setScenario("hang_with_detached_grandchild");
    await assertFailure(run(MODELS.pi), "timeout");
    assert.equal(existsSync(marker), true, "the configured binary was not used");
    await assertDead(grandchildPid(), "grandchild");
  });

  it("does not run a ps planted earlier on PATH when a run is killed", { timeout: 10_000 }, async () => {
    const planted = path.join(workDir, "planted");
    const marker = path.join(workDir, "planted-ps-ran");
    mkdirSync(planted);
    writeFileSync(
      path.join(planted, "ps"),
      `#!/bin/sh\necho ran > ${marker}\nexec /bin/ps "$@"\n`,
      { mode: 0o755 }
    );
    process.env.PATH = [planted, process.env.PATH].join(path.delimiter);
    process.env.CLI_TIMEOUT_MS = "1500";
    process.env.CLI_KILL_GRACE_MS = "200";
    setScenario("hang_with_detached_grandchild");
    await assertFailure(run(MODELS.pi), "timeout");
    assert.equal(existsSync(marker), false, "the planted ps was run");
    await assertDead(grandchildPid(), "grandchild");
  });
});

describe("cli provider login check", () => {
  for (const scenario of ["logged_out", "api_key_login"]) {
    it(`refuses claude when ${scenario}`, async () => {
      setScenario(scenario);
      await assertFailure(run(MODELS.claude), "auth");
      assert.equal(invocations().length, 1, "model must not run");
    });
  }

  it("refuses claude when the status is not JSON", async () => {
    setScenario("auth_garbage");
    await assertFailure(run(MODELS.claude), "auth");
  });

  it("refuses claude when the status command fails, whatever it printed", async () => {
    setScenario("auth_exit_nonzero");
    await assertFailure(run(MODELS.claude), "auth");
    assert.equal(invocations().length, 1, "model must not run");
  });

  it("checks the documented status command", async () => {
    await run(MODELS.claude);
    assert.deepEqual(invocations()[0]!.argv, ["auth", "status"]);
  });

  it("runs the check before every call, never reusing an earlier pass", async () => {
    await run(MODELS.claude);
    await run(MODELS.claude);
    await run(MODELS.claude);
    assert.deepEqual(
      invocations().map((i) => (i.argv[0] === "auth" ? "check" : "run")),
      ["check", "run", "check", "run", "check", "run"]
    );
  });

  it("runs one check per call when calls overlap", async () => {
    setScenario("auth_slow");
    const replies = await Promise.all([
      run(MODELS.claude),
      run(MODELS.claude),
      run(MODELS.claude),
    ]);
    assert.deepEqual(
      replies.map((reply) => reply.content),
      ["claude says hi", "claude says hi", "claude says hi"]
    );
    assert.equal(loginChecks().length, 3);
    assert.equal(modelRuns().length, 3);
  });

  it("checks the login of the environment the call runs in", async () => {
    const subscriptionHome = path.join(workDir, "home-subscription");
    const apiKeyHome = path.join(workDir, "home-api-key");
    mkdirSync(subscriptionHome);
    mkdirSync(apiKeyHome);
    writeFileSync(
      path.join(apiKeyHome, "fake-cli-login.json"),
      JSON.stringify({ loggedIn: true, authMethod: "api_key" })
    );

    process.env.HOME = subscriptionHome;
    await run(MODELS.claude);
    process.env.HOME = apiKeyHome;
    await assertFailure(run(MODELS.claude), "auth");
    process.env.HOME = subscriptionHome;
    await run(MODELS.claude);

    assert.deepEqual(
      loginChecks().map((i) => i.home),
      [subscriptionHome, apiKeyHome, subscriptionHome]
    );
    assert.deepEqual(
      modelRuns().map((i) => i.home),
      [subscriptionHome, subscriptionHome],
      "no model run in the API-key environment"
    );
  });

  it("gives the check and the run the same environment", async () => {
    await run(MODELS.claude);
    const [check, modelCall] = invocations();
    assert.deepEqual(check!.envKeys, modelCall!.envKeys);
    assert.equal(check!.home, modelCall!.home);
  });

  it("runs the model on the very binary the check ran on", async () => {
    // `claude` is found on PATH. During the check another `claude` appears in
    // a directory that comes earlier on PATH.
    const earlier = path.join(workDir, "earlier");
    const checked = path.join(workDir, "checked");
    mkdirSync(earlier);
    mkdirSync(checked);
    writeFakeCliLauncher(path.join(checked, "claude"));
    setPlantBin(path.join(earlier, "claude"));
    setScenario("auth_plants_binary");
    process.env.CLI_CLAUDE_BIN = "claude";
    process.env.PATH = [earlier, checked, process.env.PATH].join(path.delimiter);

    await run(MODELS.claude);

    assert.equal(existsSync(path.join(earlier, "claude")), true, "it was planted");
    const checkedBin = realpathSync(path.join(checked, "claude"));
    assert.deepEqual(
      invocations().map((i) => i.bin),
      [checkedBin, checkedBin]
    );
  });

  for (const [how, configured] of [
    ["named by its path", (link: string) => link],
    ["found on PATH", (link: string) => path.basename(link)],
  ] as const) {
    it(`runs the model on the file the check ran on when a symlink ${how} is re-pointed in between`, async () => {
      const checked = path.join(workDir, "checked");
      const swapped = path.join(workDir, "swapped");
      const links = path.join(workDir, "links");
      for (const directory of [checked, swapped, links]) mkdirSync(directory);
      writeFakeCliLauncher(path.join(checked, "claude"));
      writeFakeCliLauncher(path.join(swapped, "claude"));
      const link = path.join(links, "claude");
      symlinkSync(path.join(checked, "claude"), link);
      setRepoint(link, path.join(swapped, "claude"));
      setScenario("auth_repoints_symlink");
      process.env.CLI_CLAUDE_BIN = configured(link);
      process.env.PATH = [links, process.env.PATH].join(path.delimiter);

      await run(MODELS.claude);

      assert.equal(readlinkSync(link), path.join(swapped, "claude"), "it was re-pointed");
      const checkedBin = realpathSync(path.join(checked, "claude"));
      assert.deepEqual(
        invocations().map((i) => i.bin),
        [checkedBin, checkedBin]
      );
    });
  }

  it("reports a symlink to nothing as not installed, without a spawn", async () => {
    const link = path.join(workDir, "dangling");
    symlinkSync(path.join(workDir, "missing"), link);
    process.env.CLI_CLAUDE_BIN = link;
    const error = await assertFailure(run(MODELS.claude), "not_installed");
    assert.match(error.message, /CLI_CLAUDE_BIN/);
    assert.deepEqual(records(), []);
  });

  it("reports a binary name that is not on PATH as not installed", async () => {
    process.env.CLI_CLAUDE_BIN = "no-such-cli-binary-7f3a";
    const error = await assertFailure(run(MODELS.claude), "not_installed");
    assert.match(error.message, /CLI_CLAUDE_BIN/);
    assert.deepEqual(records(), []);
  });

  it("does not run a login check for pi or cursor", async () => {
    await run(MODELS.pi);
    await run(MODELS.cursor);
    assert.equal(invocations().length, 2);
  });
});

describe("cli provider output", () => {
  it("reads claude text, usage, cache tokens, cost and the duration claude measured", async () => {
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
      durationMs: 1234,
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

  it("reads cursor text, usage and duration without inventing cost or cache counts", async () => {
    assert.deepEqual(await run(MODELS.cursor), {
      content: "cursor says hi",
      usage: { promptTokens: 5, completionTokens: 6, totalTokens: 11 },
      model: MODELS.cursor,
      finishReason: "stop",
      durationMs: 987,
    });
  });
});

describe("cli provider errors", () => {
  for (const [tool, model] of Object.entries(MODELS)) {
    it(`classifies a ${tool} usage limit`, async () => {
      setScenario("usage_limit");
      // The claude login check succeeds in this scenario.
      const error = await assertFailure(run(model), "usage_limit");
      assert.equal(isCliUsageLimitError(error), true);
      assert.equal(getCliErrorKind(error), "usage_limit");
    });

    it(`classifies a ${tool} structured failure without repeating its text`, async () => {
      setScenario("failed");
      // Pi's JSON mode exits 0 when the model call failed; the others exit 1.
      const error = await assertFailure(
        run(model),
        tool === "pi" ? "bad_output" : "failed"
      );
      assert.equal(isCliUsageLimitError(error), false);
    });

    it(`classifies unparseable ${tool} output`, async () => {
      setScenario("bad_json");
      await assertFailure(run(model), "bad_output");
    });

    it(`reports a missing ${tool} binary`, async () => {
      process.env[`CLI_${tool.toUpperCase()}_BIN`] = path.join(workDir, "no");
      await assertFailure(run(model), "not_installed");
    });
  }

  for (const [tool, model] of Object.entries(MODELS)) {
    it(`does not return ${tool} text from a run that exited nonzero`, async () => {
      setScenario("exit_nonzero_success");
      const error = await assertFailure(run(model), "failed");
      assert.match(error.message, /exit 1/);
    });

    it(`does not return ${tool} text from a run that was killed`, async () => {
      setScenario("killed_after_output");
      const error = await assertFailure(run(model), "failed");
      assert.match(error.message, /signal SIGKILL/);
    });

    it(`rejects truncated ${tool} output`, async () => {
      setScenario("truncated");
      await assertFailure(run(model), "bad_output");
    });
  }

  for (const tool of ["claude", "cursor"] as const) {
    it(`rejects a ${tool} result that is not a string`, async () => {
      setScenario("result_not_string");
      await assertFailure(run(MODELS[tool]), "bad_output");
    });
  }

  for (const [scenario, kind] of [
    ["stale_then_truncated", "bad_output"],
    ["malformed_line", "bad_output"],
    ["no_completion", "bad_output"],
    ["will_retry", "bad_output"],
    ["aborted_settled", "bad_output"],
    ["success_then_error", "bad_output"],
    ["settled_missing", "bad_output"],
    ["error_then_stale_turn_end", "bad_output"],
    ["empty_final_run", "bad_output"],
    ["retry_then_failed", "bad_output"],
  ] as const) {
    it(`never returns an earlier pi message when the stream is ${scenario}`, async () => {
      setScenario(scenario);
      await assertFailure(run(MODELS.pi), kind);
    });
  }

  it("accepts a pi run that failed, retried and then completed", async () => {
    setScenario("retry_then_success");
    assert.equal((await run(MODELS.pi)).content, "pi says hi");
  });

  it("reports our own timeout even when the CLI mentioned a limit before it hung", { timeout: 10_000 }, async () => {
    process.env.CLI_TIMEOUT_MS = "1500";
    process.env.CLI_KILL_GRACE_MS = "200";
    setScenario("hang_after_limit");
    await assertFailure(run(MODELS.pi), "timeout");
    assert.equal(isAlive(modelRun().pid), false);
  });

  it("reports our own timeout when the hung CLI had echoed a prompt that mentions quota", { timeout: 10_000 }, async () => {
    process.env.CLI_TIMEOUT_MS = "1500";
    process.env.CLI_KILL_GRACE_MS = "200";
    setLeak(true);
    setScenario("hang");
    await assertFailure(run(MODELS.pi), "timeout");
    assert.match(modelRun().stdin, /quota/, "the echoed prompt mentions quota");
  });

  for (const [scenario, kind] of [
    ["api_401", "auth"],
    ["api_403", "auth"],
    ["api_429", "usage_limit"],
  ] as const) {
    it(`classifies a claude ${scenario} as ${kind}`, async () => {
      setScenario(scenario);
      await assertFailure(run(MODELS.claude), kind);
    });

    it(`classifies a claude ${scenario} as ${kind} when the prompt it echoed mentions quota`, async () => {
      // The echo is on stderr and inside the tool's own error text on stdout.
      setLeak(true);
      setScenario(scenario);
      await assertFailure(run(MODELS.claude), kind);
      assert.match(modelRun().stdin, /quota/, "the echoed prompt mentions quota");
    });
  }

  for (const [scenario, kind] of [
    ["success_api_401", "auth"],
    ["success_api_403", "auth"],
    ["success_api_429", "usage_limit"],
  ] as const) {
    it(`fails a claude run that reports an HTTP error beside a success (${scenario}) as ${kind}`, async () => {
      setScenario(scenario);
      await assertFailure(run(MODELS.claude), kind);
    });
  }

  it("does not read a usage limit out of stderr when the tool reported its own error", async () => {
    setScenario("failed_with_stderr_limit");
    await assertFailure(run(MODELS.claude), "failed");
  });

  it("returns the reply of a successful run whatever its stderr says", async () => {
    setScenario("success_with_stderr_limit");
    assert.equal((await run(MODELS.claude)).content, "claude says hi");
  });

  it("classifies an empty reply as bad_output", async () => {
    setScenario("empty");
    await assertFailure(run(MODELS.claude), "bad_output");
  });

  it("reports finishReason length when claude stopped at the token limit", async () => {
    setScenario("max_tokens");
    const reply = await run(MODELS.claude);
    assert.equal(reply.finishReason, "length");
    assert.equal(reply.content, "partial");
  });

  it("reports finishReason length when pi stopped at the token limit", async () => {
    setScenario("length");
    const reply = await run(MODELS.pi);
    assert.equal(reply.finishReason, "length");
    assert.equal(reply.content, "pi says hi");
  });

  it("does not read a usage limit out of an echoed prompt", async () => {
    setScenario("crash_after_echo");
    await assertFailure(run(MODELS.pi), "failed");
  });

  it("does not read a usage limit out of stdout that is not the tool's JSON", async () => {
    setScenario("plain_text_limit");
    await assertFailure(run(MODELS.cursor), "failed");
  });

  it("takes usage-limit patterns from CLI_USAGE_LIMIT_PATTERNS", async () => {
    setScenario("custom_limit");
    await assertFailure(run(MODELS.pi), "failed");
    // The comma inside {0,20} belongs to the expression, not to the list.
    process.env.CLI_USAGE_LIMIT_PATTERNS =
      "nothing, ration .{0,20} exhausted|ration exhausted";
    await assertFailure(run(MODELS.pi), "usage_limit");
  });

  for (const patterns of ["quota,(UNCLOSED_SECRET", "[", " , "]) {
    it(`refuses invalid CLI_USAGE_LIMIT_PATTERNS ${JSON.stringify(patterns)} before anything is spawned`, async () => {
      process.env.CLI_USAGE_LIMIT_PATTERNS = patterns;
      for (const scenario of ["success", "failed"]) {
        setScenario(scenario);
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
      setScenario("custom_limit");
      const bin = path.join(workDir, "phrase.sh");
      writeFileSync(bin, `#!/bin/sh\necho 'Error: ${phrase}' >&2\nexit 1\n`, {
        mode: 0o755,
      });
      process.env.CLI_PI_BIN = bin;
      await assertFailure(run(MODELS.pi), "usage_limit");
    });
  }

  it("describes a flag error without repeating the CLI's words", async () => {
    setScenario("flag_error");
    const error = await assertFailure(run(MODELS.pi), "failed");
    assert.match(error.message, /rejected a command-line option/);
    assert.doesNotMatch(error.message, /nope/);
  });

  it("never copies other stderr into the message", async () => {
    setScenario("stderr_content");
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

describe("cli provider classification from diagnostics", () => {
  const LIMIT = "You've hit your 5-hour limit · resets 3:20am (Europe/Lisbon)";
  const TOOLS = Object.entries(MODELS) as Array<[keyof typeof MODELS, string]>;
  /** Pi's JSON mode exits 0 when the model call failed; the others exit 1. */
  const plainFailure = (tool: string): CliErrorKind =>
    tool === "pi" ? "bad_output" : "failed";
  /** A prompt whose last line is, by itself, a complete limit message. */
  const promptEndingIn = (line: string) => [
    { role: "user" as const, content: `PRIVATE_USER first line\n${line}` },
  ];

  for (const [tool, model] of TOOLS) {
    it(`${tool}: a failure whose error field echoes a prompt that mentions quota is not a usage limit`, async () => {
      setLeak(true);
      setScenario("failed");
      await assertFailure(run(model), plainFailure(tool));
      assert.match(modelRun().stdin, /quota/, "the echoed prompt mentions quota");
    });

    it(`${tool}: a crash that echoes a prompt mentioning quota on stderr is not a usage limit`, async () => {
      setScenario("stderr_content");
      await assertFailure(run(model), "failed");
      assert.match(modelRun().stdin, /quota/, "the echoed prompt mentions quota");
    });

    it(`${tool}: the real one-line limit message as the whole error field is a usage limit`, async () => {
      setScenario("error_field");
      setSay(LIMIT);
      await assertFailure(run(model), "usage_limit");
    });

    it(`${tool}: a prompt line that is a complete limit message, echoed bare as the whole error field, is not a usage limit`, async () => {
      setScenario("error_field");
      await assertFailure(
        callCli(promptEndingIn(LIMIT), SYSTEM, { model }),
        plainFailure(tool)
      );
    });

    it(`${tool}: the limit message with other text around it in the error field is not a usage limit`, async () => {
      setScenario("error_field");
      setSay(`Request failed: ${LIMIT} Please try again later.`);
      await assertFailure(run(model), plainFailure(tool));
    });

    it(`${tool}: the real one-line limit message as the whole of stderr is a usage limit`, async () => {
      setScenario("stderr_only");
      setSay(LIMIT);
      await assertFailure(run(model), "usage_limit");
    });

    it(`${tool}: a prompt line that is a complete limit message, echoed bare as the whole of stderr, is not a usage limit`, async () => {
      setScenario("stderr_only");
      await assertFailure(
        callCli(promptEndingIn(LIMIT), SYSTEM, { model }),
        "failed"
      );
    });

    it(`${tool}: the limit message with other text around it on stderr is not a usage limit`, async () => {
      setScenario("stderr_only");
      setSay(`Request failed: ${LIMIT} Please try again later.`);
      await assertFailure(run(model), "failed");
    });
  }

  for (const [name, text] of [
    ["only a prefix", `Request failed: ${LIMIT}`],
    ["only a suffix", `${LIMIT} Please try again later.`],
    ["a second line", `${LIMIT}\nat run (cli.js:1:1)`],
    ["a line before it", `Warning: slow network\n${LIMIT}`],
  ] as const) {
    for (const scenario of ["error_field", "stderr_only"]) {
      it(`does not find the limit message inside longer text (${name}, ${scenario})`, async () => {
        setScenario(scenario);
        setSay(text);
        await assertFailure(run(MODELS.claude), "failed");
      });
    }
  }

  it("matches the limit messages the tools are known to print, each as a whole", async () => {
    for (const message of [
      LIMIT,
      "You've hit your session limit · resets 5pm",
      "You’ve hit your weekly limit · resets Jan 3, 9am (Europe/Lisbon)",
      "You've hit your weekly limit ∙ resets Monday at 15:00 (UTC+1)",
      "You have hit your ChatGPT usage limit (plus plan). Try again in ~120 min.",
      "You have hit your ChatGPT usage limit.",
      "You have hit your ChatGPT usage limit (team plan).",
      "Claude AI usage limit reached|1767225600",
    ]) {
      setScenario("error_field");
      setSay(message);
      await assertFailure(run(MODELS.pi), "usage_limit");
    }
  });

  it("does not take text after a default limit message for part of it", async () => {
    for (const message of [
      `${LIMIT} ok`,
      "You've hit your session limit · resets 5pm PRIVATE_NOTE",
      "You have hit your ChatGPT usage limit (plus plan). Try again in ~120 min. PRIVATE_NOTE",
      "You've hit your PRIVATE_NOTE: see below limit",
      "usage limit reached, PRIVATE_NOTE",
      "quota PRIVATE_NOTE",
    ]) {
      setScenario("error_field");
      setSay(message);
      await assertFailure(run(MODELS.pi), "bad_output");
    }
  });

  for (const scenario of ["error_field", "stderr_only"]) {
    it(`compares an echo with the prompt ignoring case and runs of whitespace (${scenario})`, async () => {
      setScenario(scenario);
      setSay(LIMIT);
      const spaced = LIMIT.toUpperCase().replace(/ /g, "  \t");
      assert.notEqual(spaced.toLowerCase(), LIMIT.toLowerCase());
      await assertFailure(
        callCli(promptEndingIn(`> ${spaced} <`), SYSTEM, { model: MODELS.claude }),
        "failed"
      );
    });

    it(`treats a limit message found in the system prompt as an echo (${scenario})`, async () => {
      setScenario(scenario);
      setSay(LIMIT);
      await assertFailure(
        callCli(MESSAGES, `PRIVATE_SYSTEM says: ${LIMIT}`, { model: MODELS.claude }),
        "failed"
      );
    });

    it(`treats a limit message found in the fixed system prompt argument as an echo (${scenario})`, async () => {
      process.env.CLI_FIXED_SYSTEM_PROMPT = `Reply only. ${LIMIT}`;
      setScenario(scenario);
      setSay(LIMIT);
      await assertFailure(run(MODELS.claude), "failed");
    });

    it(`ignores a diagnostic longer than CLI_DIAGNOSTIC_MAX_CHARS (${scenario})`, async () => {
      setScenario(scenario);
      setSay(LIMIT);
      process.env.CLI_DIAGNOSTIC_MAX_CHARS = String(LIMIT.length - 1);
      await assertFailure(run(MODELS.claude), "failed");
      process.env.CLI_DIAGNOSTIC_MAX_CHARS = String(LIMIT.length);
      await assertFailure(run(MODELS.claude), "usage_limit");
    });

    it(`ignores a diagnostic longer than 300 characters by default (${scenario})`, async () => {
      process.env.CLI_USAGE_LIMIT_PATTERNS = "z{1,400}";
      setScenario(scenario);
      setSay("z".repeat(301));
      await assertFailure(run(MODELS.claude), "failed");
      setSay("z".repeat(300));
      await assertFailure(run(MODELS.claude), "usage_limit");
    });

    it(`anchors a configured pattern at both ends (${scenario})`, async () => {
      process.env.CLI_USAGE_LIMIT_PATTERNS = "ration exhausted|no more ration";
      setScenario(scenario);
      for (const text of [
        "the ration exhausted",
        "ration exhausted today",
        "no more ration today",
        "the no more ration",
      ]) {
        setSay(text);
        await assertFailure(run(MODELS.claude), "failed");
      }
      for (const text of ["ration exhausted", "No More Ration", "  ration exhausted \n"]) {
        setSay(text);
        await assertFailure(run(MODELS.claude), "usage_limit");
      }
    });

    it(`never reads a limit out of an empty diagnostic (${scenario})`, async () => {
      process.env.CLI_USAGE_LIMIT_PATTERNS = "(?:ration)?";
      setScenario(scenario);
      setSay("");
      await assertFailure(run(MODELS.claude), "failed");
      setSay("ration");
      await assertFailure(run(MODELS.claude), "usage_limit");
    });
  }

  for (const patterns of [
    "ration .* exhausted",
    "quota,ration.+",
    "x{2,}",
    "ration (?:very )*exhausted",
    "ration.*?exhausted",
  ]) {
    it(`refuses the unbounded repetition in ${JSON.stringify(patterns)} before anything is spawned`, async () => {
      process.env.CLI_USAGE_LIMIT_PATTERNS = patterns;
      for (const model of Object.values(MODELS)) {
        const error = await assertFailure(run(model), "config");
        assert.equal(
          error.message,
          "CLI provider: CLI_USAGE_LIMIT_PATTERNS may only repeat with bounds ({m,n} or ?), never with *, + or {m,}"
        );
      }
      assert.deepEqual(records(), []);
    });
  }

  it("accepts a literal * or + and bounded repetition in a configured pattern", async () => {
    process.env.CLI_USAGE_LIMIT_PATTERNS =
      "limit \\* reached \\+,stars [*+]{1,3},x{2},y{0,2}z?";
    setScenario("stderr_only");
    // Each is longer than one letter: a single letter occurs in the prompt.
    for (const text of ["limit * reached +", "stars *+*", "xx", "yyz", "yy", "yz"]) {
      setSay(text);
      await assertFailure(run(MODELS.claude), "usage_limit");
    }
    for (const text of ["limit  reached", "stars ****", "x", "yyyz"]) {
      setSay(text);
      await assertFailure(run(MODELS.claude), "failed");
    }
  });

  for (const patterns of ["quota)|(.{0,300}", "quota)|(?:"]) {
    it(`refuses ${JSON.stringify(patterns)}, which would escape the anchors`, async () => {
      process.env.CLI_USAGE_LIMIT_PATTERNS = patterns;
      const error = await assertFailure(run(MODELS.claude), "config");
      assert.equal(
        error.message,
        "CLI provider: CLI_USAGE_LIMIT_PATTERNS must be a comma-separated list of valid regular expressions"
      );
      assert.deepEqual(records(), []);
    });
  }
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
    setLeak(true);
    process.env.CLI_TIMEOUT_MS = "1500";
    process.env.CLI_KILL_GRACE_MS = "200";
  });

  for (const [tool, scenario] of FAILURE_MODES) {
    it(`${tool} ${scenario}: echoed prompt text stays inside the provider`, { timeout: 10_000 }, async () => {
      setScenario(scenario);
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
    setScenario(scenario);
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
    // The grandchild is in a process group of its own.
    "hang_with_detached_grandchild",
  ]) {
    it(`kills the CLI's own child on timeout (${scenario})`, { timeout: 10_000 }, async () => {
      await assertKilled(scenario);
      await assertDead(grandchildPid(), "grandchild");
    });

    it(`kills the CLI's own child on abort (${scenario})`, { timeout: 10_000 }, async () => {
      process.env.CLI_TIMEOUT_MS = "8000";
      setScenario(scenario);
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

  it("kills a detached helper the CLI started from its SIGTERM handler, on timeout", { timeout: 10_000 }, async () => {
    setScenario("hang_term_starts_detached_grandchild");
    await assertFailure(run(MODELS.pi), "timeout");
    assert.equal(signals().length, 1, "SIGTERM is sent first");
    assert.equal(isAlive(modelRun().pid), false);
    // Started after the first listing; only the second one can have found it.
    await assertDead(grandchildPid(), "late grandchild");
  });

  it("kills a detached helper the CLI started from its SIGTERM handler, on abort", { timeout: 10_000 }, async () => {
    process.env.CLI_TIMEOUT_MS = "8000";
    setScenario("hang_term_starts_detached_grandchild");
    const controller = new AbortController();
    const pending = chat(MESSAGES, SYSTEM, {
      model: MODELS.pi,
      signal: controller.signal,
    });
    await untilReady();
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(isAlive(modelRun().pid), false);
    await assertDead(grandchildPid(), "late grandchild");
  });

  it("kills the run when the caller aborts", { timeout: 10_000 }, async () => {
    process.env.CLI_TIMEOUT_MS = "8000";
    setScenario("hang");
    const controller = new AbortController();
    const pending = run(MODELS.pi, { signal: controller.signal });
    await untilReady();
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(isAlive(modelRun().pid), false);
  });

  for (const tool of ["claude", "pi"] as const) {
    it(`spawns nothing for ${tool} when aborted before the temp directory is made`, async () => {
      const controller = new AbortController();
      const pending = run(MODELS[tool], { signal: controller.signal });
      // callCli is suspended ahead of mkdtemp, before any abort listener exists.
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
      assert.deepEqual(records(), []);
    });
  }

  it("does not start the model run when aborted during the login check", { timeout: 10_000 }, async () => {
    setScenario("auth_slow");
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
    assert.equal(response.durationMs, 1234);
  });

  it("is bounded by CLI_TIMEOUT_MS, not LLM_TIMEOUT_MS", async () => {
    process.env.LLM_TIMEOUT_MS = "1";
    const response = await chat(MESSAGES, SYSTEM, { model: MODELS.pi });
    assert.equal(response.content, "pi says hi");
  });

  it("surfaces the cli timeout kind", { timeout: 10_000 }, async () => {
    process.env.CLI_TIMEOUT_MS = "1500";
    process.env.CLI_KILL_GRACE_MS = "200";
    setScenario("hang_ignore_term");
    await assertFailure(
      chat(MESSAGES, SYSTEM, { model: MODELS.pi }),
      "timeout"
    );
  });

  it("settles a cancelled call only once the CLI is dead and its temp directory is gone", { timeout: 10_000 }, async () => {
    process.env.CLI_TIMEOUT_MS = "8000";
    // Long enough that settling at the abort itself would be caught below.
    process.env.CLI_KILL_GRACE_MS = "1000";
    setScenario("hang_ignore_term");
    const controller = new AbortController();
    const pending = chat(MESSAGES, SYSTEM, {
      model: MODELS.pi,
      signal: controller.signal,
    });
    await untilReady();
    const { pid, cwd } = modelRun();
    assert.equal(existsSync(cwd), true);
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    // Checked at once: nothing is left to finish behind the caller's back.
    assert.equal(isAlive(pid), false, "the CLI is still running");
    assert.equal(existsSync(cwd), false, "the temp directory is still there");
    assert.equal(
      records().filter((r) => r.signal === "SIGTERM").length,
      1,
      "the CLI got SIGTERM and ignored it"
    );
  });

  /** The delay of every timer armed while `work` runs. */
  async function timerDelaysDuring(
    t: TestContext,
    work: () => Promise<unknown>
  ): Promise<unknown[]> {
    const spy = t.mock.method(globalThis, "setTimeout");
    try {
      await work();
      return spy.mock.calls.map((call) => call.arguments[1]);
    } finally {
      spy.mock.restore();
    }
  }

  it("gives the run ten minutes and the login check thirty seconds by default", async (t) => {
    const delays = await timerDelaysDuring(t, () => run(MODELS.claude));
    assert.deepEqual(
      delays.filter((delay) => delay === 600_000 || delay === 30_000),
      [30_000, 600_000],
      "one timer for the login check, then one for the run"
    );
  });

  it("gives the run CLI_TIMEOUT_MS and the login check CLI_AUTH_CHECK_TIMEOUT_MS when set", async (t) => {
    process.env.CLI_TIMEOUT_MS = "123456";
    process.env.CLI_AUTH_CHECK_TIMEOUT_MS = "23456";
    const delays = await timerDelaysDuring(t, () => run(MODELS.claude));
    assert.deepEqual(
      delays.filter((delay) => typeof delay === "number" && delay > 10_000),
      [23_456, 123_456]
    );
  });

  it("ends a run at the configured timeout and names it", { timeout: 10_000 }, async () => {
    process.env.CLI_TIMEOUT_MS = "400";
    setScenario("hang");
    const startedAt = Date.now();
    const error = await assertFailure(run(MODELS.pi), "timeout");
    assert.equal(error.message, "CLI provider (pi): timed out after 400ms");
    assert.ok(Date.now() - startedAt >= 400, "it ended before its time");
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
