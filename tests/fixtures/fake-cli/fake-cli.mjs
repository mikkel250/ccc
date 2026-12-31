#!/usr/bin/env node
/**
 * Stand-in for the `claude`, `pi`, `agent` and `codex` binaries. Appends one
 * JSON line per invocation to FAKE_CLI_RECORD and prints the canned output
 * picked by FAKE_CLI_SCENARIO. The tool is recognised from argv.
 */
import { spawn } from "node:child_process";
import { appendFileSync, readdirSync } from "node:fs";

const argv = process.argv.slice(2);
const scenario = process.env.FAKE_CLI_SCENARIO ?? "success";

function record(entry) {
  appendFileSync(process.env.FAKE_CLI_RECORD, `${JSON.stringify(entry)}\n`);
}

function detectTool() {
  if (argv[0] === "auth") return "claude";
  if (argv[0] === "login" || argv[0] === "exec") return "codex";
  if (argv.includes("--strict-mcp-config")) return "claude";
  if (argv.includes("--system-prompt-override")) return "cursor";
  return "pi";
}

const tool = detectTool();
const isAuthCheck = argv[0] === "auth" || argv[0] === "login";

function finish(stdout, { stderr = "", code = 0 } = {}) {
  process.stderr.write(stderr);
  process.stdout.write(stdout);
  process.exitCode = code;
}

const jsonl = (events) => events.map((e) => `${JSON.stringify(e)}\n`).join("");

function authCheck() {
  if (tool === "claude") {
    if (scenario === "logged_out") {
      return finish(JSON.stringify({ loggedIn: false }), { code: 1 });
    }
    if (scenario === "api_key_login") {
      return finish(JSON.stringify({ loggedIn: true, authMethod: "api_key" }));
    }
    if (scenario === "auth_garbage") return finish("not json");
    return finish(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
  }
  // The real codex prints its login status on stderr.
  if (scenario === "logged_out") {
    return finish("", { stderr: "Not logged in\n", code: 1 });
  }
  if (scenario === "api_key_login") {
    return finish("", { stderr: "Logged in using an API key - sk-***\n" });
  }
  return finish("", { stderr: "Logged in using ChatGPT\n" });
}

const CLAUDE_USAGE = {
  input_tokens: 10,
  output_tokens: 20,
  cache_read_input_tokens: 30,
  cache_creation_input_tokens: 40,
};

function claude() {
  const reply = (fields) =>
    JSON.stringify({ type: "result", subtype: "success", ...fields });
  switch (scenario) {
    case "usage_limit":
      return finish(
        reply({
          is_error: true,
          result: "You've hit your session limit · resets 5pm",
        }),
        { code: 1 }
      );
    case "api_401":
      return finish(
        reply({ is_error: true, api_error_status: 401, result: "denied" }),
        { code: 1 }
      );
    case "failed":
      return finish(
        reply({ is_error: true, result: "PRIVATE_OUTPUT broke" }),
        { code: 1 }
      );
    case "empty":
      return finish(reply({ is_error: false, result: "" }));
    default:
      return finish(
        reply({
          is_error: false,
          result: "claude says hi",
          usage: CLAUDE_USAGE,
          total_cost_usd: 0.0123,
        })
      );
  }
}

function pi(prompt) {
  const user = {
    type: "message_end",
    message: { role: "user", content: [{ type: "text", text: prompt }] },
  };
  const assistant = (fields) => ({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hmm" },
        { type: "text", text: "pi says " },
        { type: "text", text: "hi" },
      ],
      usage: {
        input: 1,
        output: 2,
        cacheRead: 3,
        cacheWrite: 4,
        cost: { total: 0.5 },
      },
      stopReason: "stop",
      ...fields,
    },
  });
  const warning = "Warning: something harmless about a rate limit\n";
  switch (scenario) {
    case "usage_limit":
      return finish(
        jsonl([
          user,
          assistant({
            content: [],
            stopReason: "error",
            errorMessage: "You have hit your ChatGPT usage limit",
          }),
        ]),
        { code: 1 }
      );
    case "failed":
      // The echoed prompt mentions quota; that must not look like a limit.
      return finish(
        jsonl([
          user,
          assistant({
            content: [],
            stopReason: "error",
            errorMessage: "PRIVATE_OUTPUT broke",
          }),
        ]),
        { code: 1 }
      );
    case "crash_after_echo":
      return finish(jsonl([user]), { code: 1 });
    case "length":
      return finish(jsonl([user, assistant({ stopReason: "length" })]));
    default:
      return finish(
        jsonl([
          { type: "session" },
          user,
          assistant({ content: [{ type: "text", text: "earlier turn" }] }),
          assistant({}),
          { type: "agent_end" },
        ]),
        { stderr: warning }
      );
  }
}

function cursor() {
  switch (scenario) {
    case "usage_limit":
      return finish(
        JSON.stringify({ type: "error", message: "You're out of usage" }),
        { code: 1 }
      );
    case "failed":
      return finish(
        JSON.stringify({ type: "error", message: "PRIVATE_OUTPUT broke" }),
        { code: 1 }
      );
    default:
      return finish(
        JSON.stringify({
          type: "result",
          is_error: false,
          result: "cursor says hi",
          usage: { input_tokens: 5, output_tokens: 6 },
        })
      );
  }
}

function codex() {
  const item = (type, text) => ({
    type: "item.completed",
    item: { type, text },
  });
  const done = {
    type: "turn.completed",
    usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 7 },
  };
  switch (scenario) {
    case "usage_limit":
      return finish(
        jsonl([
          { type: "error", message: "usage limit" },
          {
            type: "turn.failed",
            error: { message: "You've hit your usage limit." },
          },
        ]),
        { code: 1 }
      );
    case "failed":
      return finish(
        jsonl([{ type: "error", message: "PRIVATE_OUTPUT broke" }]),
        { code: 1 }
      );
    case "reconnect":
    default:
      return finish(
        jsonl([
          { type: "thread.started" },
          ...(scenario === "reconnect"
            ? [{ type: "error", message: "Reconnecting... 1/5" }]
            : []),
          item("agent_message", "draft"),
          item("reasoning", "thinking"),
          item("agent_message", "codex says hi"),
          done,
        ])
      );
  }
}

function run(prompt) {
  if (isAuthCheck) return authCheck();
  switch (scenario) {
    case "hang":
    case "hang_ignore_term":
    case "hang_with_grandchild": {
      process.on("SIGTERM", () => {
        record({ signal: "SIGTERM" });
        if (scenario !== "hang_ignore_term") process.exit(143);
      });
      if (scenario === "hang_with_grandchild") {
        // Holds the stdout pipe open after this process has exited.
        const child = spawn(
          process.execPath,
          ["-e", "setTimeout(() => {}, 20000)"],
          { stdio: ["ignore", "inherit", "inherit"] }
        );
        record({ grandchildPid: child.pid });
      }
      record({ ready: true });
      setInterval(() => {}, 1000);
      return undefined;
    }
    case "bad_json":
      return finish("PRIVATE_OUTPUT {not json");
    case "flag_error":
      return finish("", {
        stderr: "error: unknown option '--nope'\n",
        code: 1,
      });
    case "stderr_content":
      return finish("", { stderr: `crash while reading ${prompt}\n`, code: 2 });
    case "plain_text_limit":
      return finish("You have hit your weekly limit\n", { code: 1 });
    case "custom_limit":
      return finish("", { stderr: "ration exhausted\n", code: 1 });
    default:
      return { claude, pi, cursor, codex }[tool](prompt);
  }
}

const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => {
  const prompt = Buffer.concat(chunks).toString("utf8");
  record({
    argv,
    envKeys: Object.keys(process.env),
    cwd: process.cwd(),
    cwdEntries: readdirSync(process.cwd()),
    stdin: prompt,
    pid: process.pid,
  });
  run(prompt);
});
