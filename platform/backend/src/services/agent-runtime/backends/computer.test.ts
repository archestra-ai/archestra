import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import config from "@/config";
import {
  A2AContextModel,
  A2ATaskModel,
  AgentRunModel,
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
} from "@/models";
import { agentBridge } from "@/services/agent-bridge";
import {
  afterEach,
  test as baseTest,
  beforeEach,
  describe,
  expect,
  type TestFixtures,
  vi,
} from "@/test";
import type { ResolvedAgentRuntime } from "@/types";
import { drainBackgroundWork } from "@/utils/background-work";
import { runTaskInAgentRuntime } from "../pod-run";
import { classifyAgentRunFailure } from "../run-failure";
import { computerAgentRuntimeBackendDriver as backend } from "./computer";

const HOST_PROGRAM = join(
  import.meta.dirname,
  "../../../../../tools/agent-bridge-host/host.mjs",
);

/** Answers each message with what a run on this computer was given. */
const FAKE_CLAUDE = `#!/usr/bin/env node
const { createInterface } = require("node:readline");
const print = (event) => console.log(JSON.stringify(event));
createInterface({ input: process.stdin }).on("line", (line) => {
  const prompt = JSON.parse(line).message.content[0].text;
  if (prompt.includes("fail")) {
    print({ type: "result", is_error: true, result: "The model refused" });
    return;
  }
  if (prompt.includes("wait")) return void setInterval(() => {}, 1000);
  print({ type: "assistant", message: { content: [{ type: "text", text: "On it." }] } });
  print({
    type: "result",
    is_error: false,
    result: JSON.stringify({
      prompt,
      cwd: process.cwd(),
      resumed: process.argv.includes("--resume"),
      baseUrl: process.env.ANTHROPIC_BASE_URL,
    }),
  });
});
`;

const test = baseTest.extend<{ setup: Setup }>({
  setup: async (
    {
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    },
    use,
  ) =>
    use(
      await makeClaudeAgent({
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      }),
    ),
});

describe("runs on a person's computer", () => {
  let server: Server;
  let url: string;
  let folder: string;
  let hosts: ChildProcess[];

  beforeEach(async () => {
    config.agentRuntime.platformBaseUrl = "https://platform.example.test";
    server = createServer((_request, response) =>
      response.writeHead(404).end(),
    );
    server.on("upgrade", (request, socket, head) =>
      agentBridge.handleUpgrade(request, socket, head),
    );
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    folder = realpathSync(mkdtempSync(join(tmpdir(), "computer-runs-")));
    mkdirSync(join(folder, "bin"));
    writeFileSync(join(folder, "bin", "claude"), FAKE_CLAUDE);
    chmodSync(join(folder, "bin", "claude"), 0o755);
    hosts = [];
  });

  afterEach(async () => {
    await drainBackgroundWork();
    for (const host of hosts) host.kill("SIGTERM");
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(folder, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  test("a run works on the starter's computer and a follow-up continues it there", async ({
    setup,
  }) => {
    await connectComputer({ ...setup, agentRuns: true });

    const first = await startRun({ ...setup, task: "Say hello" });
    const run = await AgentRunModel.findByTaskId(first.taskId);
    expect(run).toMatchObject({
      backend: "computer",
      endedAt: expect.any(Date),
    });
    const cwd = join(folder, "runs", run?.workloadName ?? "");
    expect(JSON.parse(first.text)).toMatchObject({
      prompt: expect.stringContaining("Say hello"),
      cwd,
      resumed: false,
      // Archestra as the computer reaches it, not as a container would.
      baseUrl: expect.stringContaining(`${url}/v1/anthropic/`),
    });

    const second = await startRun({
      ...setup,
      task: "Go on",
      resumeFromTaskId: first.taskId,
    });
    expect(JSON.parse(second.text)).toMatchObject({ cwd, resumed: true });
  });

  test("a harness that reports an error fails the run with its words", async ({
    setup,
  }) => {
    await connectComputer({ ...setup, agentRuns: true });
    await expect(startRun({ ...setup, task: "Please fail" })).rejects.toThrow(
      /The model refused/,
    );
  });

  test("stopping a run ends its harness and its credentials", async ({
    setup,
  }) => {
    await connectComputer({ ...setup, agentRuns: true });
    const taskId = await makeTask(setup);
    const running = startRun({ ...setup, taskId, task: "Please wait" });
    running.catch(() => {});
    const session = await vi.waitFor(
      async () => {
        const found = await AgentRunModel.findByTaskId(taskId);
        if (!found?.virtualApiKeyId) throw new Error("not launched yet");
        expect(
          agentBridge.getRun({ userId: setup.user.id, runId: found.id }).status,
        ).toBe("working");
        return found;
      },
      { timeout: 10_000 },
    );

    await backend.stopRun(session);

    await expect(running).rejects.toThrow();
    const stopped = await AgentRunModel.findByTaskId(taskId);
    expect(stopped?.virtualApiKeyId).toBeNull();
  });

  test.for([
    {
      name: "no computer is connected",
      computer: null,
      runtime: {},
      message: /none is connected/,
      code: "launch.computer_unavailable",
    },
    {
      name: "the owner did not allow Agent runs",
      computer: { agentRuns: false },
      runtime: {},
      message: /laptop is connected but does not take Agent runs/,
      code: "launch.computer_unavailable",
    },
    {
      name: "the harness is not one a computer can run",
      computer: { agentRuns: true },
      runtime: { command: null },
      message: /A custom image cannot run on a person's computer/,
      code: "launch.misconfigured",
    },
    {
      name: "the Agent restricts its network, which nothing there enforces",
      computer: { agentRuns: true },
      runtime: {
        agentNetworkPolicy: {
          egressMode: "off" as const,
          domainPreset: "none" as const,
          allowedDomains: [],
          allowedCidrs: [],
        },
      },
      message: /has a network policy/,
      code: null,
    },
  ])(
    "refuses to start when $name",
    async ({ computer, runtime, message, code }, { setup }) => {
      if (computer) await connectComputer({ ...setup, ...computer });
      const error = await startRun({
        ...setup,
        runtime: { ...setup.runtime, ...runtime },
        task: "Say hello",
      }).then(
        () => null,
        (reason: Error) => reason,
      );
      expect(error?.message).toMatch(message);
      if (code) expect(classifyAgentRunFailure(error).code).toBe(code);
      // Nothing ran, and so nothing was left on the computer.
      const runs = join(folder, "runs");
      expect(existsSync(runs) ? readdirSync(runs) : []).toEqual([]);
    },
  );

  test("another person's computer is never used", async ({
    setup,
    makeUser,
  }) => {
    const colleague = await makeUser();
    await connectComputer({ ...setup, user: colleague, agentRuns: true });
    await expect(startRun({ ...setup, task: "Say hello" })).rejects.toThrow(
      /none is connected/,
    );
  });

  async function connectComputer(params: {
    user: { id: string };
    organizationId: string;
    agentRuns: boolean;
  }): Promise<void> {
    const { hostId, token } = agentBridge.mintHostToken({
      userId: params.user.id,
      organizationId: params.organizationId,
      name: "laptop",
    });
    hosts.push(
      spawn(
        process.execPath,
        [
          HOST_PROGRAM,
          "--url",
          url,
          "--name",
          "laptop",
          "--workspace",
          folder,
          ...(params.agentRuns ? ["--agent-runs", join(folder, "runs")] : []),
        ],
        {
          env: {
            ...process.env,
            PATH: `${join(folder, "bin")}${delimiter}${process.env.PATH}`,
            ARCHESTRA_AGENT_BRIDGE_TOKEN: token,
          },
          stdio: "ignore",
        },
      ),
    );
    await vi.waitFor(
      () => {
        if (!agentBridge.findHost(hostId)) throw new Error("not connected yet");
      },
      { timeout: 10_000 },
    );
  }
});

type Setup = Awaited<ReturnType<typeof makeClaudeAgent>>;

async function makeClaudeAgent(
  fixtures: Pick<
    TestFixtures,
    | "makeOrganization"
    | "makeAdmin"
    | "makeMember"
    | "makeSecret"
    | "makeLlmProviderApiKey"
    | "makeAgent"
  >,
) {
  const { id: organizationId } = await fixtures.makeOrganization();
  const user = await fixtures.makeAdmin();
  await fixtures.makeMember(user.id, organizationId, { role: "admin" });
  const secret = await fixtures.makeSecret({ secret: { apiKey: "upstream" } });
  const key = await fixtures.makeLlmProviderApiKey(organizationId, secret.id, {
    provider: "anthropic",
  });
  const model = await ModelModel.create({
    externalId: "anthropic/claude-sonnet-4-6",
    provider: "anthropic",
    modelId: "claude-sonnet-4-6",
    inputModalities: ["text"],
    outputModalities: ["text"],
    contextLength: 1_000_000,
    supportsToolCalling: true,
    lastSyncedAt: new Date(),
  });
  await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [model.id]);
  const agent = await fixtures.makeAgent({
    organizationId,
    authorId: user.id,
    agentType: "agent",
    modelId: model.id,
    llmApiKeyId: key.id,
  });
  const runtime: ResolvedAgentRuntime = {
    agentId: agent.id,
    accountLock: null,
    organizationId,
    environmentId: null,
    secretId: null,
    image: "agent-claude-code:v1",
    command: ["archestra-claude-code"],
    inferenceProtocol: "anthropic",
    backend: "computer",
    steerMode: "tmux_keys",
    privileged: false,
    environment: null,
    credentials: null,
    ttlHours: null,
    maxCostUsd: null,
    idleTimeoutMinutes: null,
  };
  return { organizationId, user, agent, runtime };
}

async function makeTask(setup: Setup): Promise<string> {
  const context = await A2AContextModel.create({
    actorKind: "user",
    actorId: setup.user.id,
  });
  const task = await A2ATaskModel.createForRun({
    contextId: context.id,
    agentId: setup.agent.id,
  });
  return task.id;
}

async function startRun(
  params: Setup & { task: string; taskId?: string; resumeFromTaskId?: string },
): Promise<{ taskId: string; text: string }> {
  const taskId = params.taskId ?? (await makeTask(params));
  const { text } = await runTaskInAgentRuntime({
    runtime: params.runtime,
    taskId,
    agentId: params.agent.id,
    actor: {
      kind: "user",
      id: params.user.id,
      organizationId: params.organizationId,
    },
    organizationId: params.organizationId,
    runMode: "one_shot",
    task: params.task,
    // Named, so that no model is asked for a title.
    title: "Computer run",
    modelId: null,
    llmApiKeyId: null,
    ...(params.resumeFromTaskId
      ? { resumeFromTaskId: params.resumeFromTaskId }
      : {}),
  });
  return { taskId, text };
}
