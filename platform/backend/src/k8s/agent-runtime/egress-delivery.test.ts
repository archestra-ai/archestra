import { EventEmitter } from "node:events";
import type { Readable } from "node:stream";
import { Exec, KubeConfig } from "@kubernetes/client-node";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";
import type WebSocket from "ws";
import { A2AContextModel, A2ATaskModel, AgentRunModel } from "@/models";
import { afterEach, test as base, beforeEach, expect } from "@/test";
import { useMswServer } from "@/test/msw";
import type { AgentRunRecord } from "@/types";
import {
  buildEgressSidecar,
  WRITE_EGRESS_BUNDLE_COMMAND,
} from "./egress-sidecar";
import manager from "./manager";
import { AGENT_RUNTIME_WORKSPACE_LABEL } from "./naming";
import { agentSandboxApi } from "./sandbox-api";

// The manager's own requests, as the cluster sees them.
vi.mock(
  "@/k8s/agent-runtime/builtin-sandbox-controller",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/k8s/agent-runtime/builtin-sandbox-controller")
    >()),
    withBuiltinSandboxes: (customObjectsApi: unknown) => customObjectsApi,
  }),
);
vi.mock("@/logging");
// The singleton caches clients: keep this fake cluster out of shared workers.
vi.mock("@/config", async () =>
  (await import("@/test/mocks/config")).configModuleMock({
    orchestrator: {
      kubernetes: { kubeconfig: "", loadKubeconfigFromCurrentCluster: false },
    },
  }),
);

const origin = "https://kubernetes.example.test";
const secretsUrl = `${origin}/api/v1/namespaces/test/secrets`;
const sandboxUrl = `${origin}/apis/agents.x-k8s.io/v1beta1/namespaces/test/sandboxes/:name`;
const podsUrl = `${origin}/api/v1/namespaces/test/pods`;
const server = useMswServer();
const sidecar = buildEgressSidecar({
  image: "ghcr.io/archestra-ai/runtime-egress:test",
  credentialsSecret: true,
});
const bundleFor = (taskId: string) =>
  JSON.stringify({
    taskId,
    upstream: "http://platform:9000",
    replacements: [
      [
        `archestra-egress-virtual-key-${taskId}`,
        "arch_real",
        ["/v1/anthropic/agent"],
        ["authorization"],
      ],
    ],
  });
const bundle = bundleFor("turn");

type ExecCall = { container: string; command: string[]; stdin: string };
let execs: ExecCall[];
let secrets: Map<string, Record<string, string>>;
// Bumped on every write, so a stale resourceVersion conflicts as it would.
let secretVersions: Map<string, number>;
let podLabels: Record<string, string>;
let deletedPods: Array<{ name: string; uid?: string }>;

const test = base.extend<{ run: AgentRunRecord }>({
  run: async ({ makeOrganization, makeUser, makeAgent }, use) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    const agent = await makeAgent({ organizationId: organization.id });
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: user.id,
    });
    const task = await A2ATaskModel.create({
      contextId: context.id,
      agentId: agent.id,
      state: "TASK_STATE_WORKING",
    });
    await use(
      await AgentRunModel.create({
        taskId: task.id,
        agentId: agent.id,
        organizationId: organization.id,
        actorKind: "user",
        actorId: user.id,
        actorUserId: user.id,
        backend: "kubernetes",
        runtimeScope: "test",
        workloadName: "egress-test",
      }),
    );
  },
});

beforeEach(() => {
  execs = [];
  secrets = new Map();
  secretVersions = new Map();
  podLabels = {};
  deletedPods = [];
  vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(true);
  vi.spyOn(KubeConfig.prototype, "loadFromDefault").mockImplementation(
    function (this: KubeConfig) {
      this.loadFromOptions({
        clusters: [{ name: "test", server: origin }],
        users: [{ name: "test" }],
        contexts: [{ name: "test", cluster: "test", user: "test" }],
        currentContext: "test",
      });
    },
  );
  // The kubelet's exec stream is the process boundary.
  vi.spyOn(Exec.prototype, "exec").mockImplementation(async (...args) => {
    const [, , container, command, stdout, , stdin, , onStatus] = args;
    const chunks: Buffer[] = [];
    for await (const chunk of (stdin as Readable | null) ?? [])
      chunks.push(Buffer.from(chunk));
    execs.push({
      container,
      command: command as string[],
      stdin: Buffer.concat(chunks).toString("utf8"),
    });
    stdout?.write("");
    onStatus?.({ status: "Success" });
    const socket = new EventEmitter() as unknown as WebSocket;
    Object.assign(socket, { close: vi.fn() });
    return socket;
  });
  server.use(
    http.get(`${secretsUrl}/:name`, ({ params }) => {
      const data = secrets.get(String(params.name));
      return data
        ? HttpResponse.json({
            metadata: {
              name: params.name,
              labels: { [AGENT_RUNTIME_WORKSPACE_LABEL]: "egress-test" },
              resourceVersion: String(
                secretVersions.get(String(params.name)) ?? 1,
              ),
            },
            data,
          })
        : new HttpResponse(null, { status: 404 });
    }),
    http.patch(`${secretsUrl}/:name`, async ({ params, request }) => {
      const body = (await request.json()) as {
        metadata?: { resourceVersion?: string };
        data?: Record<string, string>;
        stringData?: Record<string, string>;
      };
      const name = String(params.name);
      const version = secretVersions.get(name) ?? 1;
      const expected = body.metadata?.resourceVersion;
      if (expected !== undefined && expected !== String(version))
        return HttpResponse.json(
          { kind: "Status", code: 409, reason: "Conflict" },
          { status: 409 },
        );
      secretVersions.set(name, version + 1);
      const next = { ...(secrets.get(name) ?? {}), ...(body.data ?? {}) };
      for (const [key, value] of Object.entries(body.stringData ?? {}))
        next[key] = Buffer.from(value).toString("base64");
      secrets.set(name, next);
      return HttpResponse.json({ metadata: { name }, data: next });
    }),
    http.delete(`${secretsUrl}/:name`, ({ params }) => {
      secrets.delete(String(params.name));
      return HttpResponse.json({});
    }),
    http.get(sandboxUrl, () =>
      HttpResponse.json({
        metadata: { name: "egress-test" },
        spec: { podTemplate: { spec: { containers: [] } } },
      }),
    ),
    http.patch(sandboxUrl, () => HttpResponse.json({})),
    http.get(podsUrl, () =>
      HttpResponse.json({
        items: [
          {
            metadata: { name: "worker", uid: "worker-uid", labels: podLabels },
            spec: { containers: [], initContainers: [sidecar] },
            status: { phase: "Running" },
          },
        ],
      }),
    ),
    http.patch(`${podsUrl}/:name`, () => HttpResponse.json({})),
    http.delete(`${podsUrl}/:name`, async ({ params, request }) => {
      const body = (await request.json()) as {
        preconditions?: { uid?: string };
      };
      deletedPods.push({
        name: String(params.name),
        uid: body.preconditions?.uid,
      });
      return HttpResponse.json({});
    }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

const base64 = (value: string) => Buffer.from(value).toString("base64");

test("hands the sidecar this turn's credentials before it publishes the turn", async ({
  run,
}) => {
  secrets.set(`agent-turn-${run.taskId}`, {
    request: base64("export TURN=1"),
    egress: base64(bundle),
  });

  await manager.recoverRun(run);

  expect(execs.map(({ container }) => container)).toEqual([
    "runtime-egress",
    "agent-runtime",
  ]);
  expect(execs[0]).toEqual({
    container: "runtime-egress",
    command: WRITE_EGRESS_BUNDLE_COMMAND,
    stdin: bundle,
  });
  expect(execs[1].stdin).toBe("export TURN=1");
});

test("a released run's sidecar stops forwarding and a new Pod starts with nothing", async ({
  run,
}) => {
  secrets.set("egress-test-egress-credentials", {
    "bundle.json": base64(bundleFor(run.taskId)),
  });

  await manager.releaseRun(run);

  const delivered = execs.find(
    ({ container }) => container === "runtime-egress",
  );
  expect(JSON.parse(delivered?.stdin ?? "")).toMatchObject({
    taskId: run.taskId,
    replacements: [],
  });
  expect(secrets.get("egress-test-egress-credentials")).toEqual({
    "bundle.json": "",
  });
});

test("a retained terminal keeps the sidecar's copy while the Secret is emptied", async ({
  run,
}) => {
  secrets.set("egress-test-egress-credentials", {
    "bundle.json": base64(bundleFor(run.taskId)),
  });
  // The retained-terminal check reads the tmux pane through exec.
  vi.mocked(Exec.prototype.exec).mockImplementationOnce(async (...args) => {
    args[4]?.write(`0:${run.taskId}`);
    args[8]?.({ status: "Success" });
    const socket = new EventEmitter() as unknown as WebSocket;
    Object.assign(socket, { close: vi.fn() });
    return socket;
  });

  await manager.releaseRun(run, { retainInteractiveSession: true });

  expect(
    execs.find(({ container }) => container === "runtime-egress")?.stdin,
  ).toBe(bundleFor(run.taskId));
  expect(secrets.get("egress-test-egress-credentials")).toEqual({
    "bundle.json": "",
  });
});

test("a workspace from before the sidecar is released as it always was", async ({
  run,
}) => {
  await manager.releaseRun(run);

  expect(execs.some(({ container }) => container === "runtime-egress")).toBe(
    false,
  );
});

test("a late release of an earlier turn leaves the next turn's credentials stored", async ({
  run,
}) => {
  secrets.set("egress-test-egress-credentials", {
    "bundle.json": base64(bundleFor("next-turn")),
  });

  await manager.releaseRun(run);

  expect(secrets.get("egress-test-egress-credentials")).toEqual({
    "bundle.json": base64(bundleFor("next-turn")),
  });
});

test("a Pod whose sidecar cannot be released is deleted", async ({ run }) => {
  secrets.set("egress-test-egress-credentials", {
    "bundle.json": base64(bundleFor(run.taskId)),
  });
  const exec = vi.mocked(Exec.prototype.exec).getMockImplementation();
  vi.mocked(Exec.prototype.exec).mockImplementation(async (...args) => {
    if (args[2] === "runtime-egress") throw new Error("container not found");
    return (exec as NonNullable<typeof exec>)(...args);
  });

  await manager.releaseRun(run);

  // A warm Pod's sidecar mounts no Secret, and an organization's gateway
  // token outlives the run.
  expect(deletedPods).toEqual([{ name: "worker", uid: "worker-uid" }]);
  expect(secrets.get("egress-test-egress-credentials")).toEqual({
    "bundle.json": "",
  });
});

test("a replacement for a claimed warm Pod gets the stored turn's credentials", async ({
  run,
}) => {
  podLabels["archestra.io/warm-pool"] = "pool";
  secrets.set("egress-test-egress-credentials", {
    "bundle.json": base64(bundleFor(run.taskId)),
  });

  await manager.refreshCredentials(run);

  expect(execs).toEqual([
    {
      container: "runtime-egress",
      command: WRITE_EGRESS_BUNDLE_COMMAND,
      stdin: bundleFor(run.taskId),
    },
  ]);
});

test("a release that races a rewrite of its own turn still empties the Secret", async ({
  run,
}) => {
  secrets.set("egress-test-egress-credentials", {
    "bundle.json": base64(bundleFor(run.taskId)),
  });
  // Another writer stores this turn's bundle again between read and write.
  secretVersions.set("egress-test-egress-credentials", 1);
  server.use(
    http.patch(
      `${secretsUrl}/egress-test-egress-credentials`,
      () => {
        secretVersions.set("egress-test-egress-credentials", 2);
        return HttpResponse.json(
          { kind: "Status", code: 409, reason: "Conflict" },
          { status: 409 },
        );
      },
      { once: true },
    ),
  );

  await manager.releaseRun(run);

  expect(secrets.get("egress-test-egress-credentials")).toEqual({
    "bundle.json": "",
  });
});

test("a conflict with the next turn's bundle keeps that bundle", async ({
  run,
}) => {
  secrets.set("egress-test-egress-credentials", {
    "bundle.json": base64(bundleFor(run.taskId)),
  });
  // The next turn stores its bundle between the release's read and write.
  server.use(
    http.patch(
      `${secretsUrl}/egress-test-egress-credentials`,
      () => {
        secrets.set("egress-test-egress-credentials", {
          "bundle.json": base64(bundleFor("next-turn")),
        });
        secretVersions.set("egress-test-egress-credentials", 2);
        return HttpResponse.json(
          { kind: "Status", code: 409, reason: "Conflict" },
          { status: 409 },
        );
      },
      { once: true },
    ),
  );

  await manager.releaseRun(run);

  expect(secrets.get("egress-test-egress-credentials")).toEqual({
    "bundle.json": base64(bundleFor("next-turn")),
  });
});

test("a warm sidecar that cannot be reached does not stop credential renewal", async ({
  run,
}) => {
  podLabels["archestra.io/warm-pool"] = "pool";
  secrets.set("egress-test-egress-credentials", {
    "bundle.json": base64(bundleFor(run.taskId)),
  });
  vi.mocked(Exec.prototype.exec).mockRejectedValue(
    new Error("container not found"),
  );

  await expect(manager.refreshCredentials(run)).resolves.toEqual([]);
});

test("a late release that cannot reach the sidecar leaves the next turn's Pod", async ({
  run,
}) => {
  secrets.set("egress-test-egress-credentials", {
    "bundle.json": base64(bundleFor("next-turn")),
  });
  const exec = vi.mocked(Exec.prototype.exec).getMockImplementation();
  vi.mocked(Exec.prototype.exec).mockImplementation(async (...args) => {
    if (args[2] === "runtime-egress") throw new Error("container not found");
    return (exec as NonNullable<typeof exec>)(...args);
  });

  await manager.releaseRun(run);

  expect(deletedPods).toEqual([]);
});
