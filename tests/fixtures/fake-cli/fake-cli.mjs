#!/usr/bin/env node
/**
 * Stand-in for the `claude` binary. It is started through
 * a launcher written by tests/helpers/fake-cli.ts, which names a control file
 * in FAKE_CLI_CONTROL: `{ record, scenario, leak }`. The fake appends one JSON
 * line per invocation to `record` and prints the canned output picked by
 * `scenario`.
 *
 * `leak: true` makes every model run repeat the whole prompt on stderr (also
 * shaped like flag errors) and inside whatever it prints on stdout, so tests
 * can prove none of it leaves the provider.
 *
 * `lockTempRoot: true` makes a model run take away write access to the parent
 * of its working directory, so that directory can no longer be removed.
 *
 * `say` is the text the `error_field` and `stderr_only` scenarios report. When
 * it is absent they repeat the last content line of the prompt instead, bare.
 */
import { spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const control = JSON.parse(readFileSync(process.env.FAKE_CLI_CONTROL, "utf8"));
const scenario = control.scenario ?? "success";

function record(entry) {
  appendFileSync(control.record, `${JSON.stringify(entry)}\n`);
}

const isAuthCheck = argv[0] === "auth";

/** The prompt, when the control file says `leak` and this is a model run. */
let leak = "";

function leakedStderr() {
  if (!leak) return "";
  const lines = contentLines(leak);
  return [
    ...lines.map((line) => `error: unknown option '${line}'`),
    ...lines.map((line) => `invalid argument ${line}`),
    leak,
  ].join("\n");
}

/** What `error_field` and `stderr_only` report; set once the prompt is read. */
let reported = "";

/** The prompt's lines without the role tags, which carry nothing private. */
function contentLines(prompt) {
  return prompt.split("\n").filter((line) => line && !/^<\/?\w+>$/.test(line));
}

/** Text a tool reports, with the prompt appended when leaking. */
const said = (text) => (leak ? `${text} ${leak}` : text);

function finish(stdout, { stderr = "", code = 0 } = {}) {
  process.stderr.write(stderr + leakedStderr());
  if (isAuthCheck) {
    process.stdout.write(stdout);
    process.exitCode = code;
    return;
  }
  if (scenario === "truncated") {
    process.stdout.write(stdout.slice(0, Math.floor(stdout.length / 2)));
    return;
  }
  if (scenario === "killed_after_output") {
    // Complete, success-shaped output from a process that then dies.
    process.stdout.write(stdout, () => process.kill(process.pid, "SIGKILL"));
    return;
  }
  process.stdout.write(stdout);
  process.exitCode = scenario === "exit_nonzero_success" ? 1 : code;
}

/** Login status, taken from `$HOME/fake-cli-login.json` when that file exists. */
function loginStatus() {
  const file = path.join(process.env.HOME ?? "", "fake-cli-login.json");
  return existsSync(file)
    ? readFileSync(file, "utf8")
    : JSON.stringify({ loggedIn: true, authMethod: "claude.ai" });
}

function authCheck() {
  if (scenario === "auth_plants_binary") {
    // Another executable appears earlier on PATH once the check has run.
    copyFileSync(process.env.FAKE_CLI_BIN, control.plantBin);
    chmodSync(control.plantBin, 0o755);
  }
  if (scenario === "auth_repoints_symlink") {
    // The link this check was started through names another file from now on.
    unlinkSync(control.repoint.link);
    symlinkSync(control.repoint.target, control.repoint.link);
  }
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
  if (scenario === "auth_exit_nonzero") {
    // Subscription-shaped status from a command that itself failed.
    return finish(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }), {
      code: 1,
    });
  }
  return finish(loginStatus());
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
    case "api_403":
    case "api_429":
      return finish(
        reply({
          is_error: true,
          api_error_status: Number(scenario.slice(-3)),
          result: said("request refused"),
        }),
        { code: 1 }
      );
    case "error_field":
      return finish(reply({ is_error: true, result: reported }), { code: 1 });
    case "success_api_401":
    case "success_api_403":
    case "success_api_429":
      // Says success in every other field, and exits 0.
      return finish(
        reply({
          is_error: false,
          api_error_status: Number(scenario.slice(-3)),
          result: "claude says hi",
        })
      );
    case "failed":
      return finish(
        reply({ is_error: true, result: said("PRIVATE_OUTPUT broke") }),
        { code: 1 }
      );
    case "failed_with_stderr_limit":
      // The tool's own error says nothing of a limit; only stderr does.
      return finish(reply({ is_error: true, result: "PRIVATE_OUTPUT broke" }), {
        stderr: "Error: usage limit reached\n",
        code: 1,
      });
    case "success_with_stderr_limit":
      return finish(reply({ is_error: false, result: "claude says hi" }), {
        stderr: "Error: usage limit reached\n",
      });
    case "empty":
      return finish(reply({ is_error: false, result: "" }));
    case "max_tokens":
      return finish(
        reply({ is_error: false, result: "partial", stop_reason: "max_tokens" })
      );
    case "oversized_success":
      // A well-formed success that is far larger than any test's output cap.
      return finish(reply({ is_error: false, result: "x".repeat(1 << 20) }));
    case "oversized_stderr":
      return finish(reply({ is_error: false, result: "claude says hi" }), {
        stderr: "e".repeat(1 << 20),
      });
    case "result_not_string":
      return finish(reply({ is_error: false, result: { text: "claude says hi" } }));
    default:
      return finish(
        reply({
          is_error: false,
          result: "claude says hi",
          usage: CLAUDE_USAGE,
          total_cost_usd: 0.0123,
          duration_ms: 1234,
        })
      );
  }
}

function run(prompt) {
  if (isAuthCheck) return authCheck();
  if (control.leak) leak = prompt;
  reported = control.say ?? contentLines(prompt).at(-1) ?? "";
  switch (scenario) {
    case "hang":
    case "hang_ignore_term":
    case "hang_with_grandchild":
    case "hang_with_stubborn_grandchild":
    case "hang_with_detached_grandchild":
    case "hang_term_starts_detached_grandchild":
    case "hang_after_limit": {
      if (scenario === "hang_after_limit") {
        process.stderr.write("Error: usage limit reached\n");
      }
      process.on("SIGTERM", () => {
        record({ signal: "SIGTERM" });
        if (scenario === "hang_term_starts_detached_grandchild") {
          // Started only now, after the kill began: in a group of its own,
          // holding none of this process's pipes and ignoring SIGTERM. This
          // process then stays alive through the grace period.
          const late = spawn(
            process.execPath,
            ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 20000)"],
            { stdio: "ignore", detached: true }
          );
          late.unref();
          record({ grandchildPid: late.pid });
          return;
        }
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
      } else if (
        scenario === "hang_with_stubborn_grandchild" ||
        scenario === "hang_with_detached_grandchild"
      ) {
        // Ignores SIGTERM and holds none of this process's pipes, so nothing
        // but a signal reaches it. Detached, it also leaves this process's
        // group, so a signal to that group does not reach it either.
        const child = spawn(
          process.execPath,
          [
            "-e",
            "process.on('SIGTERM', () => {}); console.log('up'); setTimeout(() => {}, 20000)",
          ],
          {
            stdio: ["ignore", "pipe", "ignore"],
            detached: scenario === "hang_with_detached_grandchild",
          }
        );
        record({ grandchildPid: child.pid });
        child.stdout.once("data", ready);
      } else {
        ready();
      }
      setInterval(() => {}, 1000);
      return undefined;
    }
    case "flood_hang": {
      // Prints without end and never exits by itself.
      record({ ready: true });
      const chunk = "x".repeat(1 << 16);
      const pump = () => {
        while (process.stdout.write(chunk));
        process.stdout.once("drain", pump);
      };
      pump();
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
    case "stderr_only":
      // Nothing on stdout: stderr is all there is, and it is one line.
      return finish("", { stderr: `${reported}\n`, code: 1 });
    case "crash_after_echo":
      return finish(prompt, { code: 1 });
    case "plain_text_limit":
      return finish(said("You have hit your weekly limit\n"), { code: 1 });
    case "custom_limit":
      return finish("", { stderr: "ration exhausted\n", code: 1 });
    default:
      return claude();
  }
}

function recordInvocation(prompt) {
  record({
    argv,
    // The launcher's own two variables are not part of what the provider passed.
    envKeys: Object.keys(process.env).filter((key) => !key.startsWith("FAKE_CLI_")),
    cwd: process.cwd(),
    cwdEntries: readdirSync(process.cwd()),
    stdin: prompt,
    pid: process.pid,
    bin: process.env.FAKE_CLI_BIN,
    home: process.env.HOME,
  });
}

if (scenario === "stdin_closed_early" && !isAuthCheck) {
  // Closes stdin without reading the prompt, then reports success anyway.
  process.stdin.destroy();
  recordInvocation("");
  claude();
} else {
  const chunks = [];
  process.stdin.on("data", (chunk) => chunks.push(chunk));
  process.stdin.on("end", () => {
    const prompt = Buffer.concat(chunks).toString("utf8");
    recordInvocation(prompt);
    if (control.lockTempRoot && !isAuthCheck) {
      // Nothing can be removed from the directory this run's directory is in.
      chmodSync(path.dirname(process.cwd()), 0o555);
    }
    run(prompt);
  });
}
