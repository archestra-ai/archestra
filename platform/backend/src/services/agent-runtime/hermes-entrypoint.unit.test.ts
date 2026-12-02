import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import { makeFastImageEntrypoint } from "@/test/subprocess-entrypoint";

const execFileAsync = promisify(execFile);
const ENTRYPOINT = path.resolve(
  import.meta.dirname,
  "../../../../docker_images/agent/bin/archestra-hermes",
);

describe("Hermes image entrypoint", () => {
  test.each(["one_shot", "interactive", "continuation", "isolated"] as const)(
    "configures and starts %s run in the native TUI",
    async (mode) => {
      const root = await mkdtemp(path.join(tmpdir(), "archestra-hermes-"));
      try {
        const entrypoint = await makeFastImageEntrypoint(
          root,
          "archestra-hermes",
        );
        const bin = path.join(root, "bin");
        const runtime = path.join(root, "runtime");
        const stateDir =
          mode === "isolated" ? path.join(root, "separate-state") : runtime;
        const workspace = path.join(root, "workspace");
        const home = path.join(root, "home");
        await Promise.all([
          mkdir(bin, { recursive: true }),
          mkdir(workspace, { recursive: true }),
          mkdir(home, { recursive: true }),
        ]);
        await writeExecutable(
          path.join(bin, "hermes"),
          `#!/bin/sh
printf '%s\n' "$@" > "$ARCHESTRA_AGENT_RUNTIME_DIR/captured-args"
  hook_script="$(jq -r '.hooks.post_llm_call[0].command' "$HERMES_HOME/config.yaml")"
  printf '%s' '{"hook_event_name":"on_session_start","session_id":"main-session","extra":{}}' | "$hook_script"
  printf '%s' '{"hook_event_name":"post_llm_call","session_id":"subagent-session","extra":{"assistant_response":"Ignore this subagent answer."}}' | "$hook_script"
  test ! -e "$ARCHESTRA_AGENT_RUNTIME_DIR/turn-complete"
  python3 - "$HERMES_HOME/state.db" <<'PYTHON'
import json
import os
import sqlite3
import sys
import time

with sqlite3.connect(sys.argv[1]) as database:
    database.execute("CREATE TABLE sessions (id TEXT, source TEXT, parent_session_id TEXT, started_at REAL)")
    database.execute("CREATE TABLE messages (id INTEGER, session_id TEXT, role TEXT, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL, active INTEGER, finish_reason TEXT)")
    database.execute("INSERT INTO sessions VALUES ('main-session', 'tui', NULL, 1)")
    if os.environ.get("ARCHESTRA_AGENT_RUNTIME_CONTINUE") == "1":
        database.execute("INSERT INTO messages VALUES (-1, 'main-session', 'assistant', 'Previous turn answer.', NULL, NULL, NULL, 1788515999, 1, 'stop')")
    database.execute("INSERT INTO messages VALUES (1, 'main-session', 'user', 'Run the task.', NULL, NULL, NULL, 1788516000, 1, NULL)")
    tool_calls = json.dumps([{"id": "call-1", "function": {"name": "read_file", "arguments": json.dumps({"path": "src/app.ts"})}}])
    database.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", (2, 'main-session', 'assistant', 'I will inspect it.', None, tool_calls, None, 1788516001, 1, None))
    database.execute("INSERT INTO messages VALUES (3, 'main-session', 'tool', 'export const ready = true;', 'call-1', NULL, 'read_file', 1788516002, 1, NULL)")
    database.commit()
    time.sleep(1)
    assert not os.path.exists(os.path.join(os.environ["ARCHESTRA_AGENT_RUNTIME_DIR"], "turn-complete")), "previous answer completed the new turn"
    database.execute("INSERT INTO messages VALUES (4, 'main-session', 'assistant', 'Hermes finished the task.', NULL, NULL, NULL, 1788516003, 1, 'stop')")
PYTHON
if [ "$ARCHESTRA_AGENT_RUNTIME_MODE" = "one_shot" ]; then
  trap 'exit 0' TERM
  while :; do sleep 1; done
else
  rm "$ARCHESTRA_AGENT_RUNTIME_DIR/hermes-main-session"
  python3 - "$HERMES_HOME/plugins/archestra-attention/__init__.py" <<'PYTHON'
import importlib.util
import os
import sqlite3
import sys
import threading
spec = importlib.util.spec_from_file_location("plugin", sys.argv[1])
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)
callbacks = {}
class Context:
    def register_hook(self, name, callback):
        callbacks[name] = callback
plugin.register(Context())
callbacks["on_session_start"](session_id="main-session")
# The final export must survive a short exclusive writer transaction.
writer = sqlite3.connect(os.path.join(os.environ["HERMES_HOME"], "state.db"), check_same_thread=False)
writer.execute("BEGIN EXCLUSIVE")
release = threading.Timer(1, writer.commit)
release.start()
try:
    callbacks["on_session_end"](session_id="main-session", completed=True)
finally:
    release.join()
    writer.close()
PYTHON
fi
`,
        );

        const attentionCommand = path.join(bin, "attention");
        await writeExecutable(
          attentionCommand,
          `#!/bin/sh
printf '%s\n' "$*" >> "$ARCHESTRA_AGENT_RUNTIME_DIR/attention-calls"
`,
        );

        const env = {
          ...process.env,
          HOME: home,
          PATH: `${bin}:${process.env.PATH}`,
          ARCHESTRA_LLM_PROXY_PROTOCOL: "openai_chat",
          ARCHESTRA_AGENT_RUNTIME_DIR: runtime,
          ARCHESTRA_AGENT_RUNTIME_NATIVE_MODEL: "test-model",
          ARCHESTRA_AGENT_RUNTIME_TASK_ID:
            "12345678-abcd-4000-8000-123456789abc",
          ARCHESTRA_AGENT_RUNTIME_WORKSPACE_ID: "agent-run-hermes-12345678",
          ARCHESTRA_AGENT_RUNTIME_TASK: "Run the task.",
          ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT:
            "Follow the configured Agent instructions.",
          ARCHESTRA_AGENT_RUNTIME_MODE:
            mode === "interactive" ? mode : "one_shot",
          ARCHESTRA_AGENT_RUNTIME_CONTINUE: mode === "continuation" ? "1" : "0",
          ARCHESTRA_AGENT_RUNTIME_NATIVE_STATE_DIR: stateDir,
          ARCHESTRA_MCP_GATEWAY_URL: "http://localhost:9000/v1/mcp/test",
          ARCHESTRA_MCP_GATEWAY_TOKEN: "test-token",
          ARCHESTRA_AGENT_ATTENTION_COMMAND: attentionCommand,
          OPENAI_API_KEY: "test-key",
          OPENAI_BASE_URL: "http://localhost:9000/v1/unified-model/test",
        };

        if (mode === "continuation") {
          await mkdir(runtime, { recursive: true });
          await writeFile(
            path.join(runtime, "hermes-main-session"),
            "main-session",
          );
        }

        const result = await execFileAsync("bash", [entrypoint], {
          cwd: workspace,
          env,
        });

        const config = JSON.parse(
          await readFile(path.join(stateDir, "hermes", "config.yaml"), "utf8"),
        );
        expect(config.plugins.enabled).toEqual(["archestra-attention"]);
        expect(config.providers.archestra.transport).toBe("openai_chat");
        // Gateway tools must be declared directly, and nothing Hermes says on a
        // first run (update notices, consent, onboarding) may hold or join a turn.
        expect(config.tools.tool_search.enabled).toBe("off");
        expect(config.updates.check).toBe(false);
        expect(config.telemetry.shared_metrics).toMatchObject({
          enabled: false,
          send: false,
        });
        expect(config.onboarding.profile_build).toBe("off");
        expect(config.mcp_servers.archestra.headers.Authorization).toBe(
          "Bearer test-token",
        );
        // Hermes reports no native session, so without this header every run of
        // the user on this Agent would share one OpenAPPA fallback root.
        for (const headers of [
          config.model.default_headers,
          config.mcp_servers.archestra.headers,
        ])
          expect(headers).toMatchObject({
            "X-Archestra-Session-Id": "agent-run-hermes-12345678",
            "X-Appa-Session-ID": "agent-run-hermes-12345678",
          });
        expect(config.hooks).toEqual({
          on_session_start: [{ command: `${runtime}/hermes-runtime-hook.sh` }],
          post_llm_call: [{ command: `${runtime}/hermes-runtime-hook.sh` }],
          on_session_end: [{ command: `${runtime}/hermes-runtime-hook.sh` }],
        });
        expect(config.hooks_auto_accept).toBe(true);
        if (mode !== "interactive") {
          expect(result.stdout).toContain("===ARCHESTRA-FINAL-ANSWER===");
          expect(result.stdout).toContain("Hermes finished the task.");
          expect(
            JSON.parse(
              await readFile(
                path.join(runtime, "readable-transcript.json"),
                "utf8",
              ),
            ),
          ).toEqual({
            version: 1,
            provider: "hermes",
            entries: [
              ...(mode === "continuation"
                ? [
                    {
                      type: "message",
                      role: "assistant",
                      text: "Previous turn answer.",
                      timestamp: "2026-09-04T09:59:59Z",
                    },
                  ]
                : []),
              {
                type: "message",
                role: "user",
                text: "Run the task.",
                timestamp: "2026-09-04T10:00:00Z",
              },
              {
                type: "message",
                role: "assistant",
                text: "I will inspect it.",
                timestamp: "2026-09-04T10:00:01Z",
              },
              {
                type: "tool_call",
                name: "read_file",
                input: '{"path":"src/app.ts"}',
                toolCallId: "call-1",
                timestamp: "2026-09-04T10:00:01Z",
              },
              {
                type: "tool_result",
                text: "export const ready = true;",
                toolCallId: "call-1",
                timestamp: "2026-09-04T10:00:02Z",
              },
              {
                type: "message",
                role: "assistant",
                text: "Hermes finished the task.",
                timestamp: "2026-09-04T10:00:03Z",
              },
            ],
          });
        } else {
          const transcript = JSON.parse(
            await readFile(
              path.join(runtime, "readable-transcript.json"),
              "utf8",
            ),
          );
          expect(
            transcript.entries.map((entry: { type: string }) => entry.type),
          ).toEqual([
            "message",
            "message",
            "tool_call",
            "tool_result",
            "message",
          ]);
          expect(transcript.entries.at(-1).text).toBe(
            "Hermes finished the task.",
          );
          await writeFile(path.join(runtime, "attention-calls"), "");
          const plugin = path.join(
            runtime,
            "hermes",
            "plugins",
            "archestra-attention",
            "__init__.py",
          );
          await runPluginCallbacks({ plugin, env });
          expect(
            await readFile(path.join(runtime, "attention-calls"), "utf8"),
          ).toBe(
            "set Input requested\nclear\nset Permission needed\nclear\nclear\nset Waiting for input\n",
          );
        }

        const args = (
          await readFile(path.join(runtime, "captured-args"), "utf8")
        )
          .trim()
          .split("\n");
        expect(args[0]).toBe("chat");
        expect(args).toContain("--tui");
        expect(args).toContain("--accept-hooks");
        expect(args.at(-1)).toBe("Run the task.");
        if (mode === "continuation") {
          expect(args[args.indexOf("--resume") + 1]).toBe("main-session");
          expect(args).not.toContain("--continue");
          await execFileAsync("python3", [
            "-c",
            `
import pathlib, sqlite3, subprocess, sys, time
runtime = pathlib.Path(sys.argv[1])
done = runtime / "repeated-prompt-complete"
answer = runtime / "repeated-prompt-answer"
watcher = subprocess.Popen([sys.executable, str(runtime / "hermes-completion-watch.py"), str(runtime / "hermes/state.db"), "Run the task.", str(answer), str(done), "4"])
try:
    time.sleep(.6)
    assert not done.exists(), "matched a previous copy of the same prompt"
    with sqlite3.connect(runtime / "hermes/state.db") as database:
        database.execute("INSERT INTO messages VALUES (5, 'main-session', 'user', 'Run the task.', NULL, NULL, NULL, 1788516010, 1, NULL)")
    time.sleep(.6)
    assert not done.exists(), "matched the previous turn answer"
    with sqlite3.connect(runtime / "hermes/state.db") as database:
        database.execute("INSERT INTO messages VALUES (6, 'main-session', 'assistant', 'New repeated-prompt answer.', NULL, NULL, NULL, 1788516011, 1, 'stop')")
    assert watcher.wait(timeout=5) == 0
    assert answer.read_text().strip() == "New repeated-prompt answer."
finally:
    if watcher.poll() is None:
        watcher.terminate()
    watcher.wait(timeout=5)
`,
            runtime,
          ]);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("rejects a non-Chat protocol before starting Hermes", async () => {
    await expect(
      execFileAsync("bash", [ENTRYPOINT], {
        env: {
          ...process.env,
          ARCHESTRA_LLM_PROXY_PROTOCOL: "openai_responses",
        },
      }),
    ).rejects.toMatchObject({ code: 78 });
  });
});

async function writeExecutable(file: string, contents: string): Promise<void> {
  await writeFile(file, contents, "utf8");
  await chmod(file, 0o755);
}

async function runPluginCallbacks(params: {
  plugin: string;
  env: NodeJS.ProcessEnv;
}): Promise<void> {
  const harness = `
import importlib.util
import sys

spec = importlib.util.spec_from_file_location("archestra_attention", sys.argv[1])
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)

callbacks = {}
class Context:
    def register_hook(self, name, callback):
        callbacks[name] = callback

plugin.register(Context())
callbacks["pre_tool_call"](tool_name="clarify")
callbacks["post_tool_call"](tool_name="clarify")
callbacks["pre_approval_request"]()
callbacks["post_approval_response"]()
callbacks["pre_llm_call"]()
callbacks["on_session_end"](completed=True)
`;
  await execFileAsync("python3", ["-c", harness, params.plugin], {
    env: params.env,
  });
}
