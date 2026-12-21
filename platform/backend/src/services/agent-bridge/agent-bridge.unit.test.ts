import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { AgentBridge, type AgentBridgeRunEvent } from "./agent-bridge";
import {
  AGENT_BRIDGE_HOST_CHANNEL_PATH,
  type AgentBridgeAgentRun,
} from "./protocol";

const HOST_PROGRAM = fileURLToPath(
  new URL("../../../../tools/agent-bridge-host/host.mjs", import.meta.url),
);

/** Stands in for a coding harness: says the prompt, then echoes its stdin. */
const FAKE_HARNESS = `#!/usr/bin/env node
console.log("prompt: " + process.argv[2]);
console.log("cwd: " + process.cwd());
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => process.stdout.write("echo: " + chunk));
process.stdin.on("end", () => process.exit(0));
`;

/**
 * Stands in for Claude Code: answers each message with what it was started
 * with. "wait" makes it work until it is stopped.
 */
const FAKE_CLAUDE = `#!/usr/bin/env node
const { readFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const print = (event) => console.log(JSON.stringify(event));
const flag = (name) => process.argv[process.argv.indexOf(name) + 1];
createInterface({ input: process.stdin }).on("line", (line) => {
  const prompt = JSON.parse(line).message.content[0].text;
  if (prompt === "wait") {
    print({ type: "assistant", message: { content: [{ type: "text", text: "pid " + process.pid }] } });
    setInterval(() => {}, 1000);
    return;
  }
  print({
    type: "result",
    is_error: false,
    result: JSON.stringify({
      prompt,
      cwd: process.cwd(),
      args: process.argv.slice(2),
      env: process.env,
      mcp: JSON.parse(readFileSync(flag("--mcp-config"), "utf8")),
      systemPrompt: readFileSync(flag("--append-system-prompt-file"), "utf8"),
    }),
  });
});
`;

const OWNER = { userId: "user-owner", organizationId: "org-1" };

describe("agent bridge with a real host program", () => {
  let bridge: AgentBridge;
  let server: Server;
  let url: string;
  let folder: string;
  let workspace: string;
  let host: ChildProcess | null;
  /** What the server does with a connection; a test can take it off. */
  let online: boolean;

  beforeEach(async () => {
    bridge = new AgentBridge({ secret: "test-secret", requestTimeoutMs: 5000 });
    server = createServer((_request, response) =>
      response.writeHead(404).end(),
    );
    online = true;
    server.on("upgrade", (request, socket, head) =>
      online
        ? bridge.handleUpgrade(request, socket, head)
        : void socket.destroy(),
    );
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    folder = realpathSync(mkdtempSync(join(tmpdir(), "agent-bridge-")));
    workspace = join(folder, "workspace");
    mkdirSync(workspace);
    writeFileSync(join(folder, "fake-harness"), FAKE_HARNESS);
    chmodSync(join(folder, "fake-harness"), 0o755);
    mkdirSync(join(folder, "bin"));
    writeFileSync(join(folder, "bin", "claude"), FAKE_CLAUDE);
    chmodSync(join(folder, "bin", "claude"), 0o755);
    host = null;
  });

  afterEach(async () => {
    host?.kill("SIGTERM");
    bridge.close();
    await new Promise((resolve) => server.close(resolve));
    rmSync(folder, { recursive: true, force: true });
  });

  async function startHost(...extraArgs: string[]): Promise<string> {
    const { hostId, token } = bridge.mintHostToken({
      ...OWNER,
      name: "laptop",
    });
    host = spawn(
      process.execPath,
      [
        HOST_PROGRAM,
        "--url",
        url,
        "--name",
        "laptop",
        "--workspace",
        workspace,
        "--harness",
        `fake=${join(folder, "fake-harness")}`,
        ...extraArgs,
      ],
      {
        env: {
          ...process.env,
          PATH: `${join(folder, "bin")}${delimiter}${process.env.PATH}`,
          OWNERS_SECRET: "not for Agents",
          ARCHESTRA_AGENT_BRIDGE_TOKEN: token,
        },
        stdio: "ignore",
      },
    );
    await waitFor(() => bridge.listHosts(OWNER.userId).length === 1);
    return hostId;
  }

  function output(runId: string): string {
    return bridge
      .getRun({ userId: OWNER.userId, runId })
      .events.filter(
        (event): event is Extract<AgentBridgeRunEvent, { data: string }> =>
          event.kind === "stdout",
      )
      .map((event) => event.data)
      .join("");
  }

  test("runs a harness in the asked folder, passes follow-ups and stops it", async () => {
    const hostId = await startHost();
    expect(bridge.listHosts(OWNER.userId)[0]).toMatchObject({
      id: hostId,
      name: "laptop",
      workspaces: [workspace],
    });

    const run = await bridge.launchRun({
      userId: OWNER.userId,
      hostId,
      harness: "fake",
      workspace,
      prompt: "say hello",
      permissionMode: "default",
    });
    await waitFor(() => output(run.id).includes(`cwd: ${workspace}`));
    expect(output(run.id)).toContain("prompt: say hello");

    bridge.sendInput({ userId: OWNER.userId, runId: run.id, text: "again" });
    await waitFor(() => output(run.id).includes("echo: again"));

    const stopped = await bridge.stopRun({
      userId: OWNER.userId,
      runId: run.id,
    });
    expect(stopped.status).toBe("stopped");
    expect(() =>
      bridge.sendInput({ userId: OWNER.userId, runId: run.id, text: "late" }),
    ).toThrow("This run has ended");
  });

  test("reports a harness that ends by itself as exited, after its last output", async () => {
    writeFileSync(
      join(folder, "fake-harness"),
      '#!/usr/bin/env node\nconsole.log("done: " + process.argv[2]);\n',
    );
    const hostId = await startHost();
    const run = await bridge.launchRun({
      userId: OWNER.userId,
      hostId,
      harness: "fake",
      workspace,
      prompt: "one shot",
      permissionMode: "default",
    });
    await waitFor(
      () =>
        bridge.getRun({ userId: OWNER.userId, runId: run.id }).status ===
        "exited",
    );
    expect(output(run.id)).toContain("done: one shot");
    expect(
      bridge.getRun({ userId: OWNER.userId, runId: run.id }).exitCode,
    ).toBe(0);
  });

  test("refuses a folder outside the ones the host allows", async () => {
    const hostId = await startHost();
    await expect(
      bridge.launchRun({
        userId: OWNER.userId,
        hostId,
        harness: "fake",
        workspace: folder,
        prompt: "escape",
        permissionMode: "default",
      }),
    ).rejects.toThrow(/outside the folders this computer allows/);
    expect(bridge.listRuns(OWNER.userId)[0]?.status).toBe("failed");
  });

  test("hides a host and its runs from everybody but the owner", async () => {
    const hostId = await startHost();
    const run = await bridge.launchRun({
      userId: OWNER.userId,
      hostId,
      harness: "fake",
      workspace,
      prompt: "mine",
      permissionMode: "default",
    });

    expect(bridge.listHosts("user-other")).toEqual([]);
    expect(bridge.listRuns("user-other")).toEqual([]);
    await expect(
      bridge.launchRun({
        userId: "user-other",
        hostId,
        harness: "fake",
        workspace,
        prompt: "theirs",
        permissionMode: "default",
      }),
    ).rejects.toThrow(/not connected/);
    expect(() =>
      bridge.getRun({ userId: "user-other", runId: run.id }),
    ).toThrow("Run not found");
  });

  describe("Agent runs", () => {
    const runsFolder = () => join(folder, "agent-runs");

    async function launchAgentRun(params: {
      hostId: string;
      runId: string;
      prompt: string;
      agentRun?: Partial<AgentBridgeAgentRun>;
    }) {
      const { agentRun, ...rest } = params;
      await bridge.launchAgentRun({
        userId: OWNER.userId,
        harness: "claude-code",
        ...rest,
        agentRun: {
          folder: "agent-run-helper-1",
          resume: false,
          id: "run-page",
          url: "https://archestra.example/chat/runs/run-page",
          systemPrompt: "Be helpful",
          llm: {
            auth: "key",
            baseUrl: "https://archestra.example/v1/anthropic/a",
            apiKey: "run-key",
            headers: { "X-Run": "1" },
          },
          mcp: {
            url: "https://archestra.example/v1/mcp/a",
            headers: { Authorization: "Bearer gateway-token" },
          },
          declareAllTools: false,
          env: {},
          files: [],
          ...agentRun,
        },
      });
    }

    function read(runId: string) {
      return bridge.getRun({ userId: OWNER.userId, runId });
    }

    /** What the fake Claude Code reported about itself in its last answer. */
    async function answer(runId: string) {
      await waitFor(() => read(runId).endedAt !== null);
      const run = read(runId);
      expect(run).toMatchObject({ status: "exited", error: null });
      return JSON.parse(run.result ?? "");
    }

    test("gives a turn its own folder and credentials, and nothing of the owner's", async () => {
      const hostId = await startHost("--agent-runs", runsFolder());
      expect(bridge.listHosts(OWNER.userId)[0]).toMatchObject({
        agentRuns: true,
        url,
      });

      await launchAgentRun({
        hostId,
        runId: "turn-1",
        prompt: "hello",
        agentRun: {
          env: { GITHUB_TOKEN: "agents-token" },
          files: [
            {
              path: "attachments/t/notes.txt",
              contentBase64: Buffer.from("notes").toString("base64"),
            },
          ],
        },
      });
      const seen = await answer("turn-1");

      const cwd = join(realpathSync(runsFolder()), "agent-run-helper-1");
      expect(seen).toMatchObject({
        prompt: "hello",
        cwd,
        systemPrompt: "Be helpful",
        env: {
          ANTHROPIC_BASE_URL: "https://archestra.example/v1/anthropic/a",
          ANTHROPIC_AUTH_TOKEN: "run-key",
          ANTHROPIC_CUSTOM_HEADERS: "X-Run: 1",
          GITHUB_TOKEN: "agents-token",
        },
        mcp: {
          mcpServers: {
            archestra: {
              url: "https://archestra.example/v1/mcp/a",
              headers: { Authorization: "Bearer gateway-token" },
            },
          },
        },
      });
      expect(seen.env).not.toHaveProperty("OWNERS_SECRET");
      expect(seen.env).not.toHaveProperty("ARCHESTRA_AGENT_BRIDGE_TOKEN");
      expect(readFileSync(join(cwd, "attachments/t/notes.txt"), "utf8")).toBe(
        "notes",
      );
      // The credentials of the turn do not stay behind.
      const state = join(runsFolder(), ".archestra", "agent-run-helper-1");
      expect(readdirSync(state)).not.toContain("claude-mcp.json");
      expect(bridge.listRuns(OWNER.userId)).toEqual([]);
    });

    test("continues the conversation of the same folder", async () => {
      const hostId = await startHost("--agent-runs", runsFolder());
      await launchAgentRun({ hostId, runId: "turn-1", prompt: "first" });
      const { args } = await answer("turn-1");
      const sessionId = args[args.indexOf("--session-id") + 1];

      await launchAgentRun({
        hostId,
        runId: "turn-2",
        prompt: "second",
        agentRun: { resume: true },
      });
      const second = await answer("turn-2");
      expect(second.args[second.args.indexOf("--resume") + 1]).toBe(sessionId);

      await expect(
        launchAgentRun({
          hostId,
          runId: "turn-3",
          prompt: "third",
          agentRun: { resume: true, folder: "agent-run-other-2" },
        }),
      ).rejects.toThrow(/no saved conversation/);
    });

    test("leaves no credentials behind when the harness cannot start", async () => {
      const hostId = await startHost("--agent-runs", runsFolder());
      writeFileSync(join(folder, "bin", "claude"), "#!/no/such/program\n");
      await expect(
        launchAgentRun({ hostId, runId: "turn-1", prompt: "hello" }),
      ).rejects.toThrow(/Could not start claude-code/);
      const state = join(runsFolder(), ".archestra", "agent-run-helper-1");
      expect(readdirSync(state)).toEqual(["session.json"]);
    });

    test("does what the owner allowed and no more", async () => {
      const hostId = await startHost(
        "--agent-runs",
        runsFolder(),
        "--agent-permissions",
        "plan",
      );
      await launchAgentRun({ hostId, runId: "turn-1", prompt: "hello" });
      const { args } = await answer("turn-1");
      expect(args[args.indexOf("--permission-mode") + 1]).toBe("plan");

      const refusals: Array<[Partial<AgentBridgeAgentRun>, RegExp]> = [
        [{ env: { NODE_OPTIONS: "--require ./x" } }, /set NODE_OPTIONS/],
        [{ env: { ANTHROPIC_API_KEY: "k" } }, /set ANTHROPIC_API_KEY/],
        [{ folder: "../elsewhere" }, /folder name is not valid/],
        [{ files: [{ path: "../x", contentBase64: "" }] }, /outside the run/],
      ];
      for (const [index, [agentRun, message]] of refusals.entries()) {
        await expect(
          launchAgentRun({
            hostId,
            runId: `refused-${index}`,
            prompt: "hello",
            agentRun,
          }),
        ).rejects.toThrow(message);
      }
      expect(existsSync(join(folder, "x"))).toBe(false);
    });

    test("are refused by a computer whose owner did not allow them", async () => {
      const hostId = await startHost();
      expect(bridge.listHosts(OWNER.userId)[0]?.agentRuns).toBe(false);
      await expect(
        launchAgentRun({ hostId, runId: "turn-1", prompt: "hello" }),
      ).rejects.toThrow(/does not take Agent runs/);
    });

    test("survive a restart of Archestra, output included", async () => {
      const hostId = await startHost("--agent-runs", runsFolder());
      await launchAgentRun({ hostId, runId: "turn-1", prompt: "hello" });
      await launchAgentRun({
        hostId,
        runId: "turn-2",
        prompt: "wait",
        agentRun: { folder: "agent-run-other-2" },
      });
      const before = await answer("turn-1");
      await waitFor(() => output("turn-2").includes("pid "));

      bridge.close();
      bridge = new AgentBridge({
        secret: "test-secret",
        requestTimeoutMs: 5000,
      });
      const owned = { userId: OWNER.userId, hostId };
      bridge.adoptAgentRun({ ...owned, runId: "turn-1" });
      bridge.adoptAgentRun({ ...owned, runId: "turn-2" });
      bridge.adoptAgentRun({ ...owned, runId: "never-started" });

      expect(await answer("turn-1")).toEqual(before);
      await waitFor(() => output("turn-2").includes("pid "));
      expect(read("turn-2").status).toBe("working");
      expect(read("never-started")).toMatchObject({
        status: "failed",
        lost: true,
      });
    });

    test("stop on a computer that was away once it returns", async () => {
      const hostId = await startHost("--agent-runs", runsFolder());
      await launchAgentRun({ hostId, runId: "turn-1", prompt: "wait" });
      await waitFor(() => output("turn-1").includes("pid "));
      const pid = Number(output("turn-1").match(/pid (\d+)/)?.[1]);

      online = false;
      server.closeAllConnections();
      disconnectAll(bridge);
      await waitFor(() => bridge.listHosts(OWNER.userId).length === 0);
      const stopped = await bridge.stopRun({
        userId: OWNER.userId,
        runId: "turn-1",
        evenIfAway: true,
      });
      expect(stopped.status).toBe("stopped");
      expect(isAlive(pid)).toBe(true);

      online = true;
      await waitFor(() => !isAlive(pid));
    });
  });

  test("refuses a host channel whose token it did not sign", async () => {
    const stranger = new AgentBridge({ secret: "other-secret" });
    const forged = stranger.mintHostToken({ ...OWNER, name: "laptop" }).token;
    stranger.close();
    const ws = new WebSocket(
      `${url.replace("http", "ws")}${AGENT_BRIDGE_HOST_CHANNEL_PATH}`,
      { headers: { Authorization: `Bearer ${forged}` } },
    );
    const status = await new Promise<number | undefined>((resolve) => {
      ws.on("unexpected-response", (_request, response) =>
        resolve(response.statusCode),
      );
      ws.on("open", () => resolve(101));
      ws.on("error", () => {});
    });
    expect(status).toBe(401);
    expect(bridge.listHosts(OWNER.userId)).toEqual([]);
  });
});

/** Drops every connection the way a lost network does, without a goodbye. */
function disconnectAll(bridge: AgentBridge): void {
  const { hosts, runs } = bridge as unknown as {
    hosts: Map<string, { ws: WebSocket }>;
    runs: Map<string, { channel: WebSocket | null }>;
  };
  for (const { ws } of hosts.values()) ws.terminate();
  for (const { channel } of runs.values()) channel?.terminate();
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
