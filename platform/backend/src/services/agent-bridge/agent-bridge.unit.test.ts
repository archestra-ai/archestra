import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { AgentBridge, type AgentBridgeRunEvent } from "./agent-bridge";
import { AGENT_BRIDGE_HOST_CHANNEL_PATH } from "./protocol";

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

const OWNER = { userId: "user-owner", organizationId: "org-1" };

describe("agent bridge with a real host program", () => {
  let bridge: AgentBridge;
  let server: Server;
  let url: string;
  let folder: string;
  let workspace: string;
  let host: ChildProcess | null;

  beforeEach(async () => {
    bridge = new AgentBridge({ secret: "test-secret", requestTimeoutMs: 5000 });
    server = createServer((_request, response) =>
      response.writeHead(404).end(),
    );
    server.on("upgrade", (request, socket, head) =>
      bridge.handleUpgrade(request, socket, head),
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
    host = null;
  });

  afterEach(async () => {
    host?.kill("SIGTERM");
    bridge.close();
    await new Promise((resolve) => server.close(resolve));
    rmSync(folder, { recursive: true, force: true });
  });

  async function startHost(): Promise<string> {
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
      ],
      {
        env: { ...process.env, ARCHESTRA_AGENT_BRIDGE_TOKEN: token },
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

async function waitFor(condition: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
