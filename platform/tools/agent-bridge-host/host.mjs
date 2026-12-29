#!/usr/bin/env node
// Agent bridge host (proof of concept).
//
// Runs on a person's computer and lets their Archestra start coding harnesses
// (Claude Code, Codex) here. It dials out to Archestra, so Archestra can run
// in a container that cannot reach this computer. Needs Node 22 or newer and
// nothing else.
//
//   ARCHESTRA_AGENT_BRIDGE_TOKEN=<token> node host.mjs --url http://localhost:3000 \
//     --workspace ~/code
//
// Options:
//   --url <origin>            Archestra's address (required)
//   --name <name>             shown in Archestra; default: this computer's name
//   --workspace <folder>      a folder runs may work in; repeat for several;
//                             default: the current folder
//   --harness <name>=<path>   an extra harness: a program started with the
//                             prompt as its only argument, follow-up messages
//                             on its stdin, one per line; repeat for several
//   --idle-minutes <n>        end a harness that waited this long for a
//                             message; default: 30
//
// The token comes from POST /api/agent-bridge/host-tokens. It is read from the
// environment so it does not show in the process list.
//
// What Archestra can and cannot do here: it picks a harness by name, a folder
// and a prompt. It cannot name a program or pass arguments; this file decides
// both. A folder outside the allowed ones is refused. The harness itself runs
// with your rights, like one you start by hand.
//
// The protocol is in backend/src/services/agent-bridge/protocol.ts.

import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";

const PROTOCOL_VERSION = 1;
const VERSION = "0.0.1-poc";
/** Frames kept per run for a resend after the run channel drops. */
const MAX_BUFFERED_FRAMES = 5000;
/** One output frame carries at most this many characters. */
const MAX_FRAME_CHARS = 64 * 1024;
const STOP_GRACE_MS = 5000;
const EXIT_FLUSH_MS = 5000;

const options = parseArgs(process.argv.slice(2));
const token = process.env.ARCHESTRA_AGENT_BRIDGE_TOKEN;
if (!options.url || !token) {
  console.error(
    "Usage: ARCHESTRA_AGENT_BRIDGE_TOKEN=<token> node host.mjs --url <origin> [--workspace <folder>]...",
  );
  process.exit(64);
}

const workspaces = (
  options.workspaces.length > 0 ? options.workspaces : [process.cwd()]
).map((folder) => realpathSync(expandHome(folder)));

/** Harness name to how it is started. Archestra only ever sends the name. */
const harnesses = new Map([
  ["claude-code", { kind: "claude", command: "claude" }],
  ["codex", { kind: "codex", command: "codex" }],
  ...options.harnesses.map(([name, command]) => [
    name,
    { kind: "plain", command: expandHome(command) },
  ]),
]);

/** Run id to its live or not yet reported run. */
const runs = new Map();
let control = null;
let stopping = false;

connectControl(0);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

function connectControl(attempt) {
  if (stopping) return;
  const ws = openSocket("/api/agent-bridge/host", token);
  let opened = false;
  ws.addEventListener("open", () => {
    opened = true;
    control = ws;
    send(ws, {
      type: "host.hello",
      protocol: PROTOCOL_VERSION,
      name: options.name ?? hostname(),
      version: VERSION,
      platform: `${process.platform}-${process.arch}`,
      harnesses: [...harnesses].map(([name, harness]) => ({
        name,
        available: isOnPath(harness.command),
      })),
      workspaces,
      // A run whose exit Archestra has not heard of counts as alive until the
      // exit below is sent, or Archestra would mark it as lost.
      runs: [...runs.keys()],
    });
    for (const run of runs.values()) {
      if (run.exit) reportExit(run);
    }
  });
  ws.addEventListener("message", (event) => {
    const frame = parse(event.data);
    if (frame?.type === "host.welcome") {
      log(`connected to ${options.url} as host ${frame.hostId}`);
    } else if (frame?.type === "run.launch") {
      launch(ws, frame);
    } else if (frame?.type === "run.stop") {
      stop(ws, frame);
    }
  });
  ws.addEventListener("close", (event) => {
    if (control === ws) control = null;
    if (stopping) return;
    const next = opened ? 0 : attempt + 1;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(next, 5));
    log(
      opened
        ? `disconnected (${event.code}); connecting again`
        : `could not connect; is the address right and the token valid? Trying again in ${delay / 1000} s`,
    );
    setTimeout(() => connectControl(next), opened ? 1000 : delay);
  });
  ws.addEventListener("error", () => {});
}

function launch(ws, frame) {
  const fail = (error) =>
    send(ws, {
      type: "run.launch.result",
      requestId: frame.requestId,
      ok: false,
      error,
    });
  const harness = harnesses.get(frame.harness);
  if (!harness || !isOnPath(harness.command)) {
    return fail(`"${frame.harness}" is not installed on this computer`);
  }
  let cwd;
  try {
    cwd = realpathSync(expandHome(frame.workspace));
    if (!statSync(cwd).isDirectory()) throw new Error("not a folder");
  } catch {
    return fail(`The folder ${frame.workspace} does not exist on this computer`);
  }
  if (!workspaces.some((root) => cwd === root || cwd.startsWith(root + sep))) {
    return fail(
      `The folder ${frame.workspace} is outside the folders this computer allows: ${workspaces.join(", ")}`,
    );
  }

  const adapter = ADAPTERS[harness.kind];
  // A clean harness, not one that thinks it runs inside another session.
  const env = { ...process.env };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.ARCHESTRA_AGENT_BRIDGE_TOKEN;

  let child;
  try {
    child = spawn(harness.command, adapter.args(frame), {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group, so a stop also ends what the harness started.
      detached: true,
    });
  } catch (error) {
    return fail(`Could not start ${frame.harness}: ${error.message}`);
  }

  const run = {
    id: frame.runId,
    harness: frame.harness,
    child,
    adapter,
    seq: 0,
    frames: [],
    sentUpTo: 0,
    channel: null,
    exit: null,
    exitReported: false,
    idleTimer: null,
  };
  runs.set(run.id, run);
  log(`run ${run.id}: started ${frame.harness} in ${cwd} (pid ${child.pid})`);

  let reported = false;
  child.once("spawn", () => {
    reported = true;
    send(ws, { type: "run.launch.result", requestId: frame.requestId, ok: true });
    connectRunChannel(run, frame.runToken, 0);
    emitTurn(run, { state: "working" });
    adapter.start?.(run, frame);
  });
  child.once("error", (error) => {
    if (!reported) {
      runs.delete(run.id);
      return fail(`Could not start ${frame.harness}: ${error.message}`);
    }
    finish(run, { exitCode: null, signal: null, error: error.message });
  });
  // Messages to a harness that already exited must not crash the host.
  child.stdin.on("error", () => {});

  lines(child.stdout, (line) => {
    emitOutput(run, "stdout", `${line}\n`);
    adapter.onLine?.(run, line);
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => emitOutput(run, "stderr", chunk));
  child.once("close", (exitCode, signal) =>
    finish(run, { exitCode, signal: signal ?? null }),
  );
}

function stop(ws, frame) {
  const run = runs.get(frame.runId);
  if (run && !run.exit) {
    log(`run ${run.id}: stopping`);
    kill(run, "SIGTERM");
    setTimeout(() => {
      if (!run.exit) kill(run, "SIGKILL");
    }, STOP_GRACE_MS).unref();
  }
  send(ws, { type: "run.stop.result", requestId: frame.requestId, ok: true });
}

function kill(run, signal) {
  try {
    process.kill(-run.child.pid, signal);
  } catch {
    run.child.kill(signal);
  }
}

function finish(run, exit) {
  if (run.exit) return;
  run.exit = exit;
  clearTimeout(run.idleTimer);
  log(
    `run ${run.id}: ended (${exit.signal ?? `code ${exit.exitCode}`})${exit.error ? `: ${exit.error}` : ""}`,
  );
  // The last output goes first: Archestra shows a run as ended once told.
  const deadline = Date.now() + EXIT_FLUSH_MS;
  const wait = () => {
    if (run.sentUpTo >= run.seq || Date.now() > deadline) return reportExit(run);
    setTimeout(wait, 50);
  };
  wait();
}

function reportExit(run) {
  if (run.exitReported || !control || control.readyState !== WebSocket.OPEN) {
    return;
  }
  run.exitReported = true;
  send(control, { type: "run.exited", runId: run.id, ...run.exit });
  // Keep the run channel a little longer for output the flush did not reach.
  setTimeout(() => {
    run.channel?.close();
    runs.delete(run.id);
  }, EXIT_FLUSH_MS).unref();
}

function emitOutput(run, stream, data) {
  for (let i = 0; i < data.length; i += MAX_FRAME_CHARS) {
    emit(run, {
      type: "run.output",
      stream,
      data: data.slice(i, i + MAX_FRAME_CHARS),
    });
  }
}

function emitTurn(run, turn) {
  emit(run, { type: "run.turn", ...turn });
  clearTimeout(run.idleTimer);
  if (turn.state === "idle" && run.adapter.endInput) {
    // Nobody wrote for a long time: let the harness end by itself.
    run.idleTimer = setTimeout(
      () => run.adapter.endInput(run),
      options.idleMinutes * 60_000,
    );
    run.idleTimer.unref();
  }
}

function emit(run, frame) {
  run.seq += 1;
  run.frames.push({ ...frame, seq: run.seq });
  if (run.frames.length > MAX_BUFFERED_FRAMES) run.frames.shift();
  flush(run);
}

function flush(run) {
  const ws = run.channel;
  if (!ws || ws.readyState !== WebSocket.OPEN || !run.attached) return;
  for (const frame of run.frames) {
    if (frame.seq <= run.sentUpTo) continue;
    send(ws, frame);
    run.sentUpTo = frame.seq;
  }
}

function connectRunChannel(run, runToken, attempt) {
  if (stopping || run.exitReported) return;
  const ws = openSocket("/api/agent-bridge/run", runToken);
  let opened = false;
  ws.addEventListener("open", () => {
    opened = true;
    run.channel = ws;
    run.attached = false;
  });
  ws.addEventListener("message", (event) => {
    const frame = parse(event.data);
    if (frame?.type === "run.attached") {
      // Archestra says what it already has; send the rest again.
      run.sentUpTo = frame.resumeFrom - 1;
      run.attached = true;
      flush(run);
    } else if (frame?.type === "run.input" && !run.exit) {
      if (!run.adapter.input) return;
      emitTurn(run, { state: "working" });
      run.adapter.input(run, frame.text);
    }
  });
  ws.addEventListener("close", () => {
    if (run.channel === ws) run.channel = null;
    const next = opened ? 0 : attempt + 1;
    setTimeout(
      () => connectRunChannel(run, runToken, next),
      Math.min(10_000, 500 * 2 ** Math.min(next, 5)),
    );
  });
  ws.addEventListener("error", () => {});
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  log("stopping; ending the harnesses this host started");
  for (const run of runs.values()) {
    if (!run.exit) kill(run, "SIGTERM");
  }
  control?.close();
  setTimeout(() => process.exit(0), 500);
}

/** How each kind of harness is started and spoken to. */
const ADAPTERS = {
  // Claude Code in print mode with streamed JSON both ways: one process
  // serves the first prompt and every follow-up of the same session.
  claude: {
    args: (frame) => [
      "-p",
      "--output-format",
      "stream-json",
      "--input-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      frame.permissionMode ?? "default",
      ...(frame.model ? ["--model", frame.model] : []),
    ],
    start: (run, frame) => ADAPTERS.claude.input(run, frame.prompt),
    input: (run, text) =>
      run.child.stdin.write(
        `${JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ type: "text", text }] },
        })}\n`,
      ),
    endInput: (run) => run.child.stdin.end(),
    onLine: (run, line) => {
      const event = parse(line);
      if (event?.type !== "result") return;
      emitTurn(run, {
        state: "idle",
        ...(typeof event.result === "string" ? { result: event.result } : {}),
        isError: event.is_error === true,
        ...(typeof event.session_id === "string"
          ? { sessionId: event.session_id }
          : {}),
      });
    },
  },
  // Codex has no streamed input in exec mode: one prompt, then it exits.
  codex: {
    args: (frame) => [
      "exec",
      "--json",
      ...(frame.model ? ["--model", frame.model] : []),
      frame.prompt,
    ],
    start: (run) => run.child.stdin.end(),
  },
  plain: {
    args: (frame) => [frame.prompt],
    input: (run, text) => run.child.stdin.write(`${text}\n`),
    endInput: (run) => run.child.stdin.end(),
  },
};

function openSocket(path, bearer) {
  const url = new URL(path, options.url);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  // Node's WebSocket takes request headers as an extension of the standard.
  return new WebSocket(url, { headers: { Authorization: `Bearer ${bearer}` } });
}

function send(ws, frame) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function lines(stream, onLine) {
  let rest = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    rest += chunk;
    let end = rest.indexOf("\n");
    while (end >= 0) {
      onLine(rest.slice(0, end));
      rest = rest.slice(end + 1);
      end = rest.indexOf("\n");
    }
  });
  stream.on("end", () => {
    if (rest) onLine(rest);
  });
}

function isOnPath(command) {
  const candidates = isAbsolute(command)
    ? [command]
    : (process.env.PATH ?? "")
        .split(delimiter)
        .filter(Boolean)
        .map((folder) => join(folder, command));
  return candidates.some((candidate) => {
    try {
      accessSync(candidate, constants.X_OK);
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

function expandHome(path) {
  return resolve(path.startsWith("~") ? join(homedir(), path.slice(1)) : path);
}

function parseArgs(args) {
  const parsed = {
    url: null,
    name: null,
    workspaces: [],
    harnesses: [],
    idleMinutes: 30,
  };
  for (let i = 0; i < args.length; i += 2) {
    const value = args[i + 1];
    if (value === undefined) fatal(`${args[i]} needs a value`);
    if (args[i] === "--url") parsed.url = value;
    else if (args[i] === "--name") parsed.name = value;
    else if (args[i] === "--workspace") parsed.workspaces.push(value);
    else if (args[i] === "--idle-minutes") parsed.idleMinutes = Number(value);
    else if (args[i] === "--harness") {
      const at = value.indexOf("=");
      if (at < 1) fatal("--harness takes <name>=<path>");
      parsed.harnesses.push([value.slice(0, at), value.slice(at + 1)]);
    } else fatal(`unknown option ${args[i]}`);
  }
  if (!(parsed.idleMinutes > 0)) fatal("--idle-minutes takes a number above 0");
  return parsed;
}

function fatal(message) {
  console.error(message);
  process.exit(64);
}

function log(message) {
  console.log(`${new Date().toISOString()} ${message}`);
}
