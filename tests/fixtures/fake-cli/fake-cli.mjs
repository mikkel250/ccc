#!/usr/bin/env node
/**
 * Stand-in for the `claude`, `pi` and `agent` binaries. Appends one
 * JSON line per invocation to FAKE_CLI_RECORD and prints the canned output
 * picked by FAKE_CLI_SCENARIO. The tool is recognised from argv.
 *
 * FAKE_CLI_LEAK=1 makes every model run repeat the whole prompt on stderr
 * (also shaped like flag errors) and inside whatever it prints on stdout, so
 * tests can prove none of it leaves the provider.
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
  if (argv.includes("--strict-mcp-config")) return "claude";
  if (argv.includes("--system-prompt-override")) return "cursor";
  return "pi";
}

const tool = detectTool();
const isAuthCheck = argv[0] === "auth";

/** The prompt, when FAKE_CLI_LEAK is on and this is a model run. */
let leak = "";

function leakedStderr() {
  if (!leak) return "";
  // Content lines only: the role tags carry nothing private.
  const lines = leak.split("\n").filter((line) => line && !/^<\/?\w+>$/.test(line));
  return [
    ...lines.map((line) => `error: unknown option '${line}'`),
    ...lines.map((line) => `invalid argument ${line}`),
    leak,
  ].join("\n");
}

/** Text a tool reports, with the prompt appended when leaking. */
const said = (text) => (leak ? `${text} ${leak}` : text);

function finish(stdout, { stderr = "", code = 0 } = {}) {
  process.stderr.write(stderr + leakedStderr());
  process.stdout.write(stdout);
  process.exitCode = code;
}

const jsonl = (events) => events.map((e) => `${JSON.stringify(e)}\n`).join("");

function authCheck() {
  if (scenario === "auth_slow") {
    record({ ready: true });
    setTimeout(
      () => finish(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })),
      400
    );
    return undefined;
  }
  if (scenario === "logged_out") {
    return finish(JSON.stringify({ loggedIn: false }), { code: 1 });
  }
  if (scenario === "api_key_login") {
    return finish(JSON.stringify({ loggedIn: true, authMethod: "api_key" }));
  }
  if (scenario === "auth_garbage") return finish("not json");
  return finish(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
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
          result: said("You've hit your session limit · resets 5pm"),
        }),
        { code: 1 }
      );
    case "api_401":
      return finish(
        reply({
          is_error: true,
          api_error_status: 401,
          result: said("denied"),
        }),
        { code: 1 }
      );
    case "failed":
      return finish(
        reply({ is_error: true, result: said("PRIVATE_OUTPUT broke") }),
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
            errorMessage: said("You have hit your ChatGPT usage limit"),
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
            errorMessage: said("PRIVATE_OUTPUT broke"),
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
        JSON.stringify({ type: "error", message: said("You're out of usage") }),
        { code: 1 }
      );
    case "failed":
      return finish(
        JSON.stringify({ type: "error", message: said("PRIVATE_OUTPUT broke") }),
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

function run(prompt) {
  if (isAuthCheck) return authCheck();
  if (process.env.FAKE_CLI_LEAK === "1") leak = prompt;
  switch (scenario) {
    case "hang":
    case "hang_ignore_term":
    case "hang_with_grandchild":
    case "hang_with_stubborn_grandchild": {
      process.on("SIGTERM", () => {
        record({ signal: "SIGTERM" });
        if (scenario !== "hang_ignore_term") process.exit(143);
      });
      process.stdout.write(leak);
      process.stderr.write(leakedStderr());
      const ready = () => record({ ready: true });
      if (scenario === "hang_with_grandchild") {
        // Holds the stdout pipe open after this process has exited.
        const child = spawn(
          process.execPath,
          ["-e", "setTimeout(() => {}, 20000)"],
          { stdio: ["ignore", "inherit", "inherit"] }
        );
        record({ grandchildPid: child.pid });
        ready();
      } else if (scenario === "hang_with_stubborn_grandchild") {
        // Ignores SIGTERM and holds none of this process's pipes, so nothing
        // but a signal to the whole process group reaches it.
        const child = spawn(
          process.execPath,
          [
            "-e",
            "process.on('SIGTERM', () => {}); console.log('up'); setTimeout(() => {}, 20000)",
          ],
          { stdio: ["ignore", "pipe", "ignore"] }
        );
        record({ grandchildPid: child.pid });
        child.stdout.once("data", ready);
      } else {
        ready();
      }
      setInterval(() => {}, 1000);
      return undefined;
    }
    case "bad_json":
      return finish(said("PRIVATE_OUTPUT {not json"));
    case "flag_error":
      return finish("", {
        stderr: "error: unknown option '--nope'\n",
        code: 1,
      });
    case "stderr_content":
      return finish("", { stderr: `crash while reading ${prompt}\n`, code: 2 });
    case "plain_text_limit":
      return finish(said("You have hit your weekly limit\n"), { code: 1 });
    case "custom_limit":
      return finish("", { stderr: "ration exhausted\n", code: 1 });
    default:
      return { claude, pi, cursor }[tool](prompt);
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
