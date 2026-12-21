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
//   --agent-runs <folder>     let runs of your Archestra Agents work here, each
//                             in a folder of its own inside this one; off
//                             unless set
//   --agent-permissions <m>   what an Agent run may do without asking, and so
//                             at all, for nobody is there to ask: plan (read),
//                             acceptEdits (also change its folder; default) or
//                             bypassPermissions (anything you can do)
//   --agent-env <NAME>        a variable an Agent may set for its runs, next to
//                             credentials such as GITHUB_TOKEN; repeatable
//
// The token comes from POST /api/agent-bridge/host-tokens. It is read from the
// environment so it does not show in the process list.
//
// What Archestra can and cannot do here: it picks a harness by name, a folder
// and a prompt. It cannot name a program or pass arguments; this file decides
// both. A folder outside the allowed ones is refused. The harness itself runs
// with your rights, like one you start by hand.
//
// An Agent run follows instructions that the Agent's author wrote, so it gets
// less of you: its own folder, its own harness settings and history, none of
// your other environment variables, and only the permissions chosen above. Its
// model calls and tools go through Archestra. Its files stay on this computer
// until you delete them.
//
// The protocol is in backend/src/services/agent-bridge/protocol.ts.

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";

const PROTOCOL_VERSION = 1;
const VERSION = "0.0.1-poc";
/** Frames kept per run for a resend after the run channel drops. */
const MAX_BUFFERED_FRAMES = 5000;
/** An Agent run is resent whole after Archestra restarts. */
const MAX_BUFFERED_AGENT_FRAMES = 50_000;
/** One output frame carries at most this many characters. */
const MAX_FRAME_CHARS = 64 * 1024;
const STOP_GRACE_MS = 5000;
const EXIT_FLUSH_MS = 5000;
/** How long an ended run waits for Archestra to confirm that it knows. */
const UNCONFIRMED_EXIT_MS = 60 * 60_000;
/** Holds each Agent run's harness settings and history, beside its folder. */
const AGENT_STATE_FOLDER = ".archestra";
/** What an Agent run gets of this program's own environment. */
const AGENT_INHERITED_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TZ",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];
/**
 * Variables an Agent may set without --agent-env. Others can make a program
 * run something else (NODE_OPTIONS, GIT_SSH_COMMAND, PATH), which would go
 * around the permissions chosen here.
 */
const CREDENTIAL_NAME = /^[A-Z][A-Z0-9_]*_(TOKEN|KEY|KEY_ID|SECRET|PASSWORD)$/;
/** These belong to the harness's connection to Archestra. */
const RESERVED_NAME = /^(ANTHROPIC|CLAUDE|OPENAI|CODEX|ARCHESTRA)_/;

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

/** Where Agent runs work, or null when the owner did not allow them. */
const agentRunsFolder = options.agentRuns
  ? createFolder(expandHome(options.agentRuns))
  : null;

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
        followUps: Boolean(ADAPTERS[harness.kind].input),
        agentRuns: Boolean(ADAPTERS[harness.kind].agentRun),
      })),
      workspaces,
      // A run whose exit Archestra has not confirmed counts as alive, or
      // Archestra would mark it as lost.
      runs: [...runs.keys()],
      url: options.url,
      agentRuns: agentRunsFolder !== null,
    });
    for (const run of runs.values()) {
      if (run.exit) reportExitOnceFlushed(run);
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
    } else if (frame?.type === "run.exited.ack") {
      forget(runs.get(frame.runId));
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
  const adapter = ADAPTERS[harness.kind];
  let plan;
  try {
    plan = frame.agentRun
      ? planAgentRun(harness, adapter, frame)
      : planRun(adapter, frame);
  } catch (error) {
    return fail(error.message);
  }

  let child;
  try {
    child = spawn(harness.command, plan.args, {
      cwd: plan.cwd,
      env: plan.env,
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group, so a stop also ends what the harness started.
      detached: true,
    });
  } catch (error) {
    removeTurnSecrets(plan.agentRun);
    return fail(`Could not start ${frame.harness}: ${error.message}`);
  }

  const run = {
    id: frame.runId,
    harness: frame.harness,
    child,
    adapter,
    agentRun: plan.agentRun ?? null,
    seq: 0,
    frames: [],
    sentUpTo: 0,
    channel: null,
    attached: false,
    exit: null,
    forgotten: false,
    idleTimer: null,
  };
  runs.set(run.id, run);
  log(
    `run ${run.id}: started ${frame.harness} in ${plan.cwd} (pid ${child.pid})`,
  );

  let reported = false;
  child.once("spawn", () => {
    reported = true;
    send(ws, { type: "run.launch.result", requestId: frame.requestId, ok: true });
    connectRunChannel(run, frame.runToken, 0);
    emitTurn(run, { state: "working", prompt: frame.prompt });
    adapter.start?.(run, frame);
  });
  child.once("error", (error) => {
    if (!reported) {
      runs.delete(run.id);
      removeTurnSecrets(run.agentRun);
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

/** A run its owner started by hand, in a folder they named. */
function planRun(adapter, frame) {
  let cwd;
  try {
    cwd = realpathSync(expandHome(frame.workspace));
    if (!statSync(cwd).isDirectory()) throw new Error("not a folder");
  } catch {
    throw new Error(
      `The folder ${frame.workspace} does not exist on this computer`,
    );
  }
  if (!workspaces.some((root) => isInside(cwd, root))) {
    throw new Error(
      `The folder ${frame.workspace} is outside the folders this computer allows: ${workspaces.join(", ")}`,
    );
  }
  // A clean harness, not one that thinks it runs inside another session.
  const env = { ...process.env };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.ARCHESTRA_AGENT_BRIDGE_TOKEN;
  return { cwd, env, args: adapter.args(frame) };
}

/**
 * A turn of an Agent run. Its folder keeps the files; the state folder beside
 * it keeps what the harness needs to go on with the conversation.
 */
function planAgentRun(harness, adapter, frame) {
  const { agentRun } = frame;
  if (!agentRunsFolder) {
    throw new Error(
      "This computer does not take Agent runs. Start its agent bridge with --agent-runs <folder>",
    );
  }
  if (!adapter.agentRun) {
    throw new Error(`"${frame.harness}" cannot do Agent runs`);
  }
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(agentRun.folder)) {
    throw new Error("The run's folder name is not valid");
  }
  for (const run of runs.values()) {
    if (run.agentRun?.folder === agentRun.folder && !run.exit) {
      throw new Error("The previous turn of this run is still ending");
    }
  }
  const refused = Object.keys(agentRun.env).filter((name) => !mayAgentSet(name));
  if (refused.length > 0) {
    throw new Error(
      `This computer does not let an Agent set ${refused.join(", ")}. Its owner can allow that with --agent-env <NAME>`,
    );
  }

  const cwd = createFolder(join(agentRunsFolder, agentRun.folder));
  if (cwd !== join(agentRunsFolder, agentRun.folder)) {
    throw new Error("The run's folder leads somewhere else");
  }
  const state = createFolder(
    join(agentRunsFolder, AGENT_STATE_FOLDER, agentRun.folder),
  );
  const run = {
    folder: agentRun.folder,
    state,
    sessionId: agentRun.resume ? readSession(state, frame.harness) : null,
    harness: frame.harness,
    secretFiles: [],
  };
  for (const file of agentRun.files) writeInput(cwd, file);

  const { args, env } = adapter.agentRun({ harness, frame, run });
  return {
    cwd,
    args,
    env: {
      ...Object.fromEntries(
        AGENT_INHERITED_ENV.filter((name) => process.env[name] !== undefined).map(
          (name) => [name, process.env[name]],
        ),
      ),
      ...agentRun.env,
      ARCHESTRA_AGENT_RUNTIME_RUN_ID: agentRun.id,
      ARCHESTRA_AGENT_RUNTIME_RUN_URL: agentRun.url,
      ...env,
    },
    agentRun: run,
  };
}

function mayAgentSet(name) {
  if (RESERVED_NAME.test(name)) return false;
  return CREDENTIAL_NAME.test(name) || options.agentEnv.includes(name);
}

/** The harness itself may have left links in the folder: do not follow them. */
function writeInput(cwd, file) {
  const path = resolve(cwd, file.path);
  if (!isInside(path, cwd) || path === cwd) {
    throw new Error("An attached file has a path outside the run's folder");
  }
  if (createFolder(dirname(path)) !== dirname(path)) {
    throw new Error("The folder for attached files leads somewhere else");
  }
  rmSync(path, { force: true });
  writeFileSync(path, Buffer.from(file.contentBase64, "base64"), {
    flag: "wx",
  });
}

function readSession(state, harness) {
  let session = null;
  try {
    session = parse(readFileSync(join(state, "session.json"), "utf8"));
  } catch {}
  if (session?.harness !== harness || typeof session.id !== "string") {
    throw new Error(
      "This computer has no saved conversation for this run, so it cannot continue it",
    );
  }
  return session.id;
}

function saveSession(run, id) {
  if (run.sessionId === id) return;
  run.sessionId = id;
  writeSecret(
    join(run.state, "session.json"),
    JSON.stringify({ harness: run.harness, id }),
  );
}

/** A file for this turn only: it holds credentials, so it goes with the run. */
function writeTurnSecret(run, name, content) {
  const path = join(run.state, name);
  writeSecret(path, content);
  run.secretFiles.push(path);
  return path;
}

function removeTurnSecrets(run) {
  for (const path of run?.secretFiles ?? []) rmSync(path, { force: true });
}

function writeSecret(path, content) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  rmSync(path, { force: true });
  writeFileSync(path, content, { mode: 0o600 });
}

function stop(ws, frame) {
  const run = runs.get(frame.runId);
  const answer = () =>
    send(ws, { type: "run.stop.result", requestId: frame.requestId, ok: true });
  if (!run || run.exit) return answer();
  log(`run ${run.id}: stopping`);
  // Answer once the harness is gone, so the next turn finds the folder free.
  run.child.once("close", answer);
  kill(run, "SIGTERM");
  setTimeout(() => {
    if (!run.exit) kill(run, "SIGKILL");
  }, STOP_GRACE_MS).unref();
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
  removeTurnSecrets(run.agentRun);
  setTimeout(() => forget(run), UNCONFIRMED_EXIT_MS).unref();
  reportExitOnceFlushed(run);
}

/** The last output goes first: Archestra shows a run as ended once told. */
function reportExitOnceFlushed(run) {
  const deadline = Date.now() + EXIT_FLUSH_MS;
  const wait = () => {
    if (run.forgotten) return;
    const flushed = run.attached && run.sentUpTo >= run.seq;
    if (flushed || Date.now() > deadline) return reportExit(run);
    setTimeout(wait, 50);
  };
  wait();
}

/** Repeated on each connection until Archestra confirms it. */
function reportExit(run) {
  if (run.forgotten || !control || control.readyState !== WebSocket.OPEN) {
    return;
  }
  send(control, {
    type: "run.exited",
    runId: run.id,
    ...run.exit,
    lastSeq: run.seq,
  });
}

function forget(run) {
  if (!run?.exit || run.forgotten) return;
  run.forgotten = true;
  runs.delete(run.id);
  // Keep the run channel a little longer for output the flush did not reach.
  setTimeout(() => run.channel?.close(), EXIT_FLUSH_MS).unref();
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
    // An Agent run is one turn; the next one resumes the session.
    if (run.agentRun) return run.adapter.endInput(run);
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
  const kept = run.agentRun ? MAX_BUFFERED_AGENT_FRAMES : MAX_BUFFERED_FRAMES;
  if (run.frames.length > kept) run.frames.shift();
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
  if (stopping || run.forgotten) return;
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
      // Archestra may have restarted since it was told.
      if (run.exit) reportExit(run);
    } else if (frame?.type === "run.input" && !run.exit) {
      if (!run.adapter.input || run.child.stdin.writableEnded) return;
      emitTurn(run, { state: "working", prompt: frame.text });
      run.adapter.input(run, frame.text);
    }
  });
  ws.addEventListener("close", () => {
    if (run.channel === ws) {
      run.channel = null;
      run.attached = false;
    }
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
    // The image does the same: docker_images/agent/bin/archestra-claude-code.
    agentRun: ({ frame, run }) => {
      const { llm, mcp, declareAllTools, systemPrompt } = frame.agentRun;
      const resume = run.sessionId;
      if (!resume) saveSession(run, randomUUID());
      const mcpConfig = writeTurnSecret(
        run,
        "claude-mcp.json",
        JSON.stringify({
          mcpServers: {
            archestra: {
              type: "http",
              alwaysLoad: true,
              discoveryCache: false,
              ...mcp,
            },
          },
        }),
      );
      const prompt = writeTurnSecret(run, "system-prompt.md", systemPrompt);
      return {
        args: [
          "-p",
          "--output-format",
          "stream-json",
          "--input-format",
          "stream-json",
          "--verbose",
          "--permission-mode",
          options.agentPermissions,
          "--mcp-config",
          mcpConfig,
          "--strict-mcp-config",
          // Settings in the run's folder could be the Agent's own work: a
          // hook or a permission it wrote there must not count next turn.
          "--setting-sources",
          "user",
          // Archestra decides about its own tools; nobody is here to ask.
          "--allowedTools",
          "mcp__archestra",
          "--append-system-prompt-file",
          prompt,
          ...(frame.model ? ["--model", frame.model] : []),
          ...(resume ? ["--resume", resume] : ["--session-id", run.sessionId]),
        ],
        env: {
          CLAUDE_CONFIG_DIR: join(run.state, "claude"),
          CLAUDE_CODE_GATEWAY_HINT_HEADERS: "1",
          ANTHROPIC_CUSTOM_HEADERS: Object.entries(llm.headers)
            .map(([name, value]) => `${name}: ${value}`)
            .join("\n"),
          ...(declareAllTools ? { ENABLE_TOOL_SEARCH: "false" } : {}),
          ...(llm.auth === "bedrock"
            ? {
                CLAUDE_CODE_USE_BEDROCK: "1",
                ANTHROPIC_BEDROCK_BASE_URL: llm.baseUrl,
                AWS_BEARER_TOKEN_BEDROCK: llm.apiKey,
                AWS_REGION: llm.region ?? "us-east-1",
              }
            : {
                ANTHROPIC_BASE_URL: llm.baseUrl,
                [llm.auth === "claude_subscription"
                  ? "CLAUDE_CODE_OAUTH_TOKEN"
                  : "ANTHROPIC_AUTH_TOKEN"]: llm.apiKey,
              }),
        },
      };
    },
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
    start: (run, frame) => run.child.stdin.end(run.agentRun ? frame.prompt : ""),
    // The image does the same: docker_images/agent/bin/archestra-codex.
    agentRun: ({ harness, frame, run }) => {
      const { llm, mcp, declareAllTools, systemPrompt } = frame.agentRun;
      const home = join(run.state, "codex");
      const { Authorization, ...mcpHeaders } = mcp.headers;
      const catalog = declareAllTools ? codexCatalog(harness, home) : null;
      const config = [
        `model = ${toml(frame.model)}`,
        'model_provider = "archestra"',
        'approval_policy = "never"',
        `sandbox_mode = ${toml(CODEX_SANDBOX[options.agentPermissions])}`,
        "check_for_update_on_startup = false",
        `developer_instructions = ${toml(systemPrompt)}`,
        ...(catalog
          ? ['web_search = "disabled"', `model_catalog_json = ${toml(catalog)}`]
          : []),
        "[model_providers.archestra]",
        'name = "Archestra"',
        `base_url = ${toml(llm.baseUrl)}`,
        'env_key = "OPENAI_API_KEY"',
        'wire_api = "responses"',
        "[model_providers.archestra.http_headers]",
        ...Object.entries(llm.headers).map(tomlEntry),
        "[mcp_servers.archestra]",
        "required = true",
        `url = ${toml(mcp.url)}`,
        'bearer_token_env_var = "ARCHESTRA_MCP_GATEWAY_TOKEN"',
        "[mcp_servers.archestra.http_headers]",
        ...Object.entries(mcpHeaders).map(tomlEntry),
        ...(catalog ? ["[features]", "code_mode_host = false"] : []),
      ];
      writeSecret(join(home, "config.toml"), `${config.join("\n")}\n`);
      run.secretFiles.push(join(home, "config.toml"));
      return {
        // "-" reads the prompt from stdin, where no process list shows it.
        args: [
          "exec",
          "--json",
          "--skip-git-repo-check",
          ...(run.sessionId ? ["resume", run.sessionId] : []),
          "-",
        ],
        env: {
          CODEX_HOME: home,
          OPENAI_API_KEY: llm.apiKey,
          ARCHESTRA_MCP_GATEWAY_TOKEN: Authorization.replace(/^Bearer /, ""),
        },
      };
    },
    onLine: (run, line) => {
      const event = parse(line);
      if (event?.type === "thread.started" && run.agentRun) {
        saveSession(run.agentRun, event.thread_id);
      } else if (
        event?.type === "item.completed" &&
        event.item?.type === "agent_message"
      ) {
        run.lastMessage = event.item.text;
      } else if (event?.type === "turn.completed") {
        emitTurn(run, { state: "idle", result: run.lastMessage ?? "" });
      } else if (event?.type === "turn.failed") {
        emitTurn(run, {
          state: "idle",
          result: event.error?.message ?? "The turn failed",
          isError: true,
        });
      }
    },
  },
  plain: {
    args: (frame) => [frame.prompt],
    input: (run, text) => run.child.stdin.write(`${text}\n`),
    endInput: (run) => run.child.stdin.end(),
  },
};

const CODEX_SANDBOX = {
  plan: "read-only",
  acceptEdits: "workspace-write",
  bypassPermissions: "danger-full-access",
};

/**
 * Codex's own model catalog hides tools behind a search or a script. This copy
 * declares each one, so Guardrails can judge its calls.
 */
function codexCatalog(harness, home) {
  const bundled = spawnSync(harness.command, ["debug", "models", "--bundled"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 15_000,
  });
  const catalog = parse(bundled.stdout);
  if (!Array.isArray(catalog?.models)) {
    throw new Error("Codex could not prepare its model catalog for Guardrails");
  }
  for (const model of catalog.models) {
    model.tool_mode = "direct";
    model.supports_search_tool = false;
  }
  const path = join(home, "model-catalog.json");
  writeSecret(path, JSON.stringify(catalog));
  return path;
}

/** A JSON string is also a TOML one. */
function toml(value) {
  return JSON.stringify(value ?? "");
}

function tomlEntry([name, value]) {
  return `${toml(name)} = ${toml(value)}`;
}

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

function isInside(path, root) {
  return path === root || path.startsWith(root + sep);
}

/** Creates the folder if needed and answers where it really is. */
function createFolder(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return realpathSync(path);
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
    agentRuns: null,
    agentPermissions: "acceptEdits",
    agentEnv: [],
  };
  for (let i = 0; i < args.length; i += 2) {
    const value = args[i + 1];
    if (value === undefined) fatal(`${args[i]} needs a value`);
    if (args[i] === "--url") parsed.url = value;
    else if (args[i] === "--name") parsed.name = value;
    else if (args[i] === "--workspace") parsed.workspaces.push(value);
    else if (args[i] === "--idle-minutes") parsed.idleMinutes = Number(value);
    else if (args[i] === "--agent-runs") parsed.agentRuns = value;
    else if (args[i] === "--agent-permissions") parsed.agentPermissions = value;
    else if (args[i] === "--agent-env") parsed.agentEnv.push(value);
    else if (args[i] === "--harness") {
      const at = value.indexOf("=");
      if (at < 1) fatal("--harness takes <name>=<path>");
      parsed.harnesses.push([value.slice(0, at), value.slice(at + 1)]);
    } else fatal(`unknown option ${args[i]}`);
  }
  if (!(parsed.idleMinutes > 0)) fatal("--idle-minutes takes a number above 0");
  if (
    !["plan", "acceptEdits", "bypassPermissions"].includes(
      parsed.agentPermissions,
    )
  ) {
    fatal(
      "--agent-permissions takes plan, acceptEdits or bypassPermissions",
    );
  }
  return parsed;
}

function fatal(message) {
  console.error(message);
  process.exit(64);
}

function log(message) {
  console.log(`${new Date().toISOString()} ${message}`);
}
