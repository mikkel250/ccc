import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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
    CLI_CODEX_BIN: FAKE_CLI,
    CLI_ENV_PASSTHROUGH: "FAKE_CLI_RECORD,FAKE_CLI_SCENARIO",
    CLI_AUTH_CHECK_TTL_MS: "0",
    FAKE_CLI_RECORD: recordFile,
    FAKE_CLI_SCENARIO: "success",
  });
});

afterEach(() => {
  for (const entry of records()) {
    const pid = entry.grandchildPid;
    if (typeof pid === "number" && isAlive(pid)) process.kill(pid, "SIGKILL");
  }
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
    .filter((i) => i.argv[0] !== "auth" && i.argv[0] !== "login")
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
  codex: "cli/codex/gpt-y",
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

  it("runs codex read-only and ephemeral", async () => {
    await run(MODELS.codex);
    const base = [
      "exec",
      "-",
      "--json",
      "--skip-git-repo-check",
      "--ephemeral",
      "--sandbox",
      "read-only",
      "--color",
      "never",
      "-m",
      "gpt-y",
      "-c",
      'web_search="disabled"',
    ];
    assert.deepEqual(modelRun().argv, base);
    await run(MODELS.codex, { reasoningEffort: "medium" });
    assert.deepEqual(modelRun().argv, [
      ...base,
      "-c",
      'model_reasoning_effort="medium"',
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
    await run(MODELS.codex);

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
    assert.equal(invocations().length, 4);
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
  for (const tool of ["claude", "codex"] as const) {
    for (const scenario of ["logged_out", "api_key_login"]) {
      it(`refuses ${tool} when ${scenario}`, async () => {
        process.env.FAKE_CLI_SCENARIO = scenario;
        await assertFailure(run(MODELS[tool]), "auth");
        assert.equal(invocations().length, 1, "model must not run");
      });
    }
  }

  it("refuses claude when the status is not JSON", async () => {
    process.env.FAKE_CLI_SCENARIO = "auth_garbage";
    await assertFailure(run(MODELS.claude), "auth");
  });

  it("checks the documented status commands", async () => {
    await run(MODELS.claude);
    await run(MODELS.codex);
    assert.deepEqual(invocations()[0]!.argv, ["auth", "status"]);
    assert.deepEqual(invocations()[2]!.argv, ["login", "status"]);
  });

  it("caches a passing check for CLI_AUTH_CHECK_TTL_MS", async () => {
    process.env.CLI_AUTH_CHECK_TTL_MS = "60000";
    // A path of its own, so no earlier test has filled the cache for it.
    const bin = path.join(workDir, "claude");
    symlinkSync(FAKE_CLI, bin);
    process.env.CLI_CLAUDE_BIN = bin;
    await run(MODELS.claude);
    await run(MODELS.claude);
    assert.equal(
      invocations().filter((i) => i.argv[0] === "auth").length,
      1
    );
  });

  it("repeats the check once the TTL has passed", async () => {
    await run(MODELS.codex);
    await run(MODELS.codex);
    assert.equal(
      invocations().filter((i) => i.argv[0] === "login").length,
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

  it("reads the last codex agent message and turn usage", async () => {
    assert.deepEqual(await run(MODELS.codex), {
      content: "codex says hi",
      usage: {
        promptTokens: 100,
        completionTokens: 7,
        totalTokens: 107,
        cachedPromptTokens: 60,
      },
      model: MODELS.codex,
      finishReason: "stop",
    });
  });

  it("accepts a codex run that reported a reconnect and then completed", async () => {
    process.env.FAKE_CLI_SCENARIO = "reconnect";
    assert.equal((await run(MODELS.codex)).content, "codex says hi");
  });
});

describe("cli provider errors", () => {
  for (const [tool, model] of Object.entries(MODELS)) {
    it(`classifies a ${tool} usage limit`, async () => {
      process.env.FAKE_CLI_SCENARIO = "usage_limit";
      // The claude/codex login check succeeds in this scenario.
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

  it("keeps a flag error's detail", async () => {
    process.env.FAKE_CLI_SCENARIO = "flag_error";
    const error = await assertFailure(run(MODELS.pi), "failed");
    assert.match(error.message, /unknown option '--nope'/);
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

  it(
    "returns when a grandchild keeps the output pipe open",
    { timeout: 10_000 },
    async () => {
      await assertKilled("hang_with_grandchild");
    }
  );

  it("kills the run when the caller aborts", { timeout: 10_000 }, async () => {
    process.env.CLI_TIMEOUT_MS = "8000";
    process.env.FAKE_CLI_SCENARIO = "hang";
    const controller = new AbortController();
    const pending = run(MODELS.pi, { signal: controller.signal });
    while (!records().some((r) => r.ready)) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(isAlive(modelRun().pid), false);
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
