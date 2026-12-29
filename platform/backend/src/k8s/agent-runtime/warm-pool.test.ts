import { resolveAgentRuntimeTiers } from "@archestra/shared";
import { CustomObjectsApi, KubeConfig } from "@kubernetes/client-node";
import { HttpResponse, http } from "msw";
import { expect, test, vi } from "vitest";
import config from "@/config";
import { createK8sClients } from "@/k8s/shared";
import logger from "@/logging";
import { AgentModel, EnvironmentModel, OrganizationModel } from "@/models";
import {
  runtimeSystemPrompt,
  tierResources,
} from "@/services/agent-runtime/runtime-tiers";
import { useMswServer } from "@/test/msw";
import { resolveAgentRunEgress } from "./egress-image";
import type { KubernetesAgentRunLaunchSpec } from "./manifests";
import { agentSandboxApi } from "./sandbox-api";
import {
  agentWarmPoolManager,
  readWorkspaceSandbox,
  servedLaunchSpec,
} from "./warm-pool";
import { warmPoolTemplate } from "./warm-pool-template";

// The manager's own requests, as the cluster sees them: the built-in
// controller that serves these kinds has suites of its own.
vi.mock(
  "@/k8s/agent-runtime/builtin-sandbox-controller",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/k8s/agent-runtime/builtin-sandbox-controller")
    >()),
    withBuiltinSandboxes: (customObjectsApi: unknown) => customObjectsApi,
  }),
);

const server = useMswServer();

test("shares warm capacity across tasks and Agents without exposing their instructions or credentials", () => {
  const first = warmPoolTemplate(SPEC);
  const second = warmPoolTemplate({
    ...SPEC,
    agentRuntimeId: "other-agent",
    taskId: "other-task",
    frozenName: "other-workspace",
    command: ["private-command"],
    env: { PRIVATE_TASK: "private-instructions" },
    secretEnv: { PRIVATE_KEY: "private-credential" },
  });
  expect(second).toEqual(first);
  expect(JSON.stringify(second)).not.toMatch(
    /private-command|private-instructions|private-credential|other-agent|other-task|other-workspace/,
  );
  // An upstream default public-internet policy would bypass restricted Environment egress.
  expect(second.spec.networkPolicyManagement).toBe("Unmanaged");
});

test("keeps the credential sidecar in a pool Pod without any run's Secret", () => {
  const template = warmPoolTemplate({
    ...SPEC,
    egress: {
      image: "ghcr.io/archestra-ai/runtime-egress:1.6.0",
      upstream: "http://archestra-platform.archestra.svc:9000",
    },
    secretEnv: { ARCHESTRA_MCP_GATEWAY_TOKEN: "private-gateway-token" },
  });
  const pod = template.spec.podTemplate.spec;
  const sidecar = pod.initContainers?.find(
    ({ name }) => name === "runtime-egress",
  );

  expect(sidecar?.volumeMounts?.map(({ name }) => name)).toEqual([
    "runtime-egress-live",
    "runtime-egress-ca",
  ]);
  expect(pod.volumes?.map(({ name }) => name)).toEqual([
    "runtime-egress-live",
    "runtime-egress-ca",
  ]);
  expect(JSON.stringify(template)).not.toMatch(
    /private-gateway-token|workspace-egress-credentials/,
  );
});

test.for([
  { poolScope: "other-organization:environment" },
  { poolScope: "organization:other-environment" },
  { namespace: "other-namespace" },
  { image: "other-image:v1" },
  { privileged: true },
  { resources: { cpuRequest: "2" } },
  { workspaceStorageSize: "50Gi" },
  { workspaceStorageClass: "other-storage" },
  { nodeSelector: { node: "other-pool" } },
  { runtimeClassName: "gvisor" },
  { imagePullSecrets: ["private-registry"] },
  {
    effectiveNetworkPolicy: {
      source: "environment" as const,
      policy: {
        egressMode: "off" as const,
        domainPreset: "none" as const,
        allowedDomains: [],
        allowedCidrs: [],
      },
    },
  },
])("does not allocate incompatible warm capacity: %j", (change) => {
  expect(warmPoolTemplate({ ...SPEC, ...change }).name).not.toBe(
    warmPoolTemplate(SPEC).name,
  );
});

test("falls back to direct Sandbox creation when extensions or a compatible pool are unavailable", async () => {
  config.agentRuntime.warmPoolSize = 1;
  server.use(
    http.get(
      `${ORIGIN}/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/test/sandboxwarmpools/:name`,
      () => HttpResponse.json({ code: 404 }, { status: 404 }),
    ),
  );
  expect(
    await agentWarmPoolManager.claim({ api: api(), spec: SPEC }),
  ).toBeNull();
});

test("cold-starts a floating image instead of claiming a potentially stale pool", async () => {
  config.agentRuntime.warmPoolSize = 1;
  expect(
    await agentWarmPoolManager.claim({
      api: api(),
      spec: {
        ...SPEC,
        image: "registry.example.test/agent-claude-code:latest",
      },
    }),
  ).toBeNull();
});

test("claims without environment or disk overrides that would force an upstream cold start", async () => {
  config.agentRuntime.warmPoolSize = 1;
  let submitted: Record<string, unknown> | undefined;
  server.use(
    http.get(
      `${ORIGIN}/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/test/sandboxwarmpools/:name`,
      () => HttpResponse.json({}),
    ),
    http.post(
      `${ORIGIN}/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/test/sandboxclaims`,
      async ({ request }) => {
        submitted = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(submitted, { status: 201 });
      },
    ),
  );
  expect(await agentWarmPoolManager.claim({ api: api(), spec: SPEC })).toEqual({
    tier: null,
  });
  expect(submitted?.spec).not.toHaveProperty("env");
  expect(submitted?.spec).not.toHaveProperty("volumeClaimTemplates");
  expect(JSON.stringify(submitted)).not.toContain("secret-value");
});

test("serves a drained or missing tier from the larger tier's ready pool, never from a smaller one", async () => {
  config.agentRuntime.warmPoolSize = 1;
  // The organization's sizes: L is enlarged, so the claim must use the
  // spec's sizes rather than the code defaults.
  const sizes = {
    M: { cpuRequest: "2", memoryRequest: "4Gi", memoryLimit: "8Gi" },
    L: { cpuRequest: "6", memoryRequest: "12Gi", memoryLimit: "24Gi" },
  };
  // L's volume is larger too: a claim that moves up must carry L's size, or
  // it looks for a pool that does not exist.
  const volumes = { M: "20Gi", L: "60Gi" };
  const warmTiers = {
    M: [
      {
        tier: "M" as const,
        resources: sizes.M,
        workspaceStorageSize: volumes.M,
        workspaceGiB: 20,
      },
      {
        tier: "L" as const,
        resources: sizes.L,
        workspaceStorageSize: volumes.L,
        workspaceGiB: 60,
      },
    ],
    L: [
      {
        tier: "L" as const,
        resources: sizes.L,
        workspaceStorageSize: volumes.L,
        workspaceGiB: 60,
      },
    ],
  };
  const sized = (tier: "M" | "L") => ({
    ...SPEC,
    tier,
    warmTiers: warmTiers[tier],
    resources: sizes[tier],
    workspaceStorageSize: volumes[tier],
  });
  const poolName = {
    M: warmPoolTemplate(sized("M")).name,
    L: warmPoolTemplate(sized("L")).name,
  };
  // Ready Sandboxes per tier; a missing key means the pool does not exist.
  let ready: Partial<Record<"M" | "L", number>> = {};
  type Claim = { spec?: { warmPoolRef?: { name: string } } };
  let submitted: Claim | undefined;
  server.use(
    http.get(
      `${ORIGIN}/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/test/sandboxwarmpools/:name`,
      ({ params }) => {
        const tier = (["M", "L"] as const).find(
          (t) => poolName[t] === params.name,
        );
        return tier && ready[tier] !== undefined
          ? HttpResponse.json({ status: { readyReplicas: ready[tier] } })
          : HttpResponse.json({ code: 404 }, { status: 404 });
      },
    ),
    http.post(
      `${ORIGIN}/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/test/sandboxclaims`,
      async ({ request }) => {
        submitted = (await request.json()) as typeof submitted;
        return HttpResponse.json(submitted, { status: 201 });
      },
    ),
  );
  const claim = async (tier: "M" | "L") => {
    submitted = undefined;
    const result = await agentWarmPoolManager.claim({
      api: api(),
      spec: sized(tier),
    });
    // Set by the POST handler during the claim; TypeScript cannot see that.
    const sent = submitted as Claim | undefined;
    return { result, pool: sent?.spec?.warmPoolRef?.name };
  };

  // Both ready: the requested tier serves.
  ready = { M: 1, L: 1 };
  expect(await claim("M")).toEqual({ result: { tier: "M" }, pool: poolName.M });
  // M drained or missing, L ready: the run is promoted to L.
  ready = { M: 0, L: 1 };
  expect(await claim("M")).toEqual({ result: { tier: "L" }, pool: poolName.L });
  ready = { L: 1 };
  expect(await claim("M")).toEqual({ result: { tier: "L" }, pool: poolName.L });
  // Both drained: the run waits on its own pool to refill.
  ready = { M: 0, L: 0 };
  expect(await claim("M")).toEqual({ result: { tier: "M" }, pool: poolName.M });
  // No M pool and an empty L pool: a larger tier never gets a waiting claim.
  ready = { L: 0 };
  expect(await claim("M")).toEqual({ result: null, pool: undefined });
  // An L run is never demoted to a ready M pool.
  ready = { M: 1 };
  expect(await claim("L")).toEqual({ result: null, pool: undefined });
  ready = { M: 1, L: 0 };
  expect(await claim("L")).toEqual({ result: { tier: "L" }, pool: poolName.L });
});

/** The default tiers' container resources, by name. */
const DEFAULT_SIZES = Object.fromEntries(
  resolveAgentRuntimeTiers(null, { defaultWarmSpares: 0 }).tiers.map((tier) => [
    tier.name,
    tierResources(tier),
  ]),
);

test("keeps tier L spares apart: none by default, and no pool slot taken from the other tiers", async () => {
  const runtime = (tier: "M" | "L") => ({
    image: "runtime:v1",
    command: null,
    inferenceProtocol: "anthropic" as const,
    backend: "kubernetes" as const,
    steerMode: "tmux_keys" as const,
    privileged: false,
    resources: null,
    tier,
    environment: null,
    credentials: null,
    ttlHours: null,
    idleTimeoutMinutes: null,
  });
  // The organization's administrator settings for its tiers (null: defaults).
  let agentRuntimeTiers: Record<string, Record<string, unknown>> | null = null;
  const candidate = (id: string, tier: "M" | "L") => ({
    id,
    organizationId: "org",
    ...NO_OWN_PLACEMENT,
    environmentId: null,
    runtime: runtime(tier),
    namespace: "test",
    placement: null,
    defaultNamespace: null,
    agentPolicy: null,
    environmentPolicy: null,
    defaultPolicy: null,
    agentRuntimeTiers,
  });
  vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(true);
  // The L Agent ran most recently, so it comes first.
  vi.spyOn(AgentModel, "listWarmPoolCandidates").mockImplementation(
    async () =>
      [candidate("tilt", "L"), candidate("worker", "M")] as Awaited<
        ReturnType<typeof AgentModel.listWarmPoolCandidates>
      >,
  );
  vi.spyOn(EnvironmentModel, "listAll").mockResolvedValue([]);
  vi.spyOn(OrganizationModel, "listDefaultEngineTargets").mockResolvedValue([
    { id: "org", defaultEnvironmentNamespace: null },
  ] as Awaited<ReturnType<typeof OrganizationModel.listDefaultEngineTargets>>);
  const kubeConfig = new KubeConfig();
  kubeConfig.loadFromOptions({
    clusters: [{ name: "test", server: ORIGIN }],
    users: [{ name: "test" }],
    contexts: [{ name: "test", cluster: "test", user: "test" }],
    currentContext: "test",
  });
  Object.assign(agentWarmPoolManager, {
    clients: createK8sClients(kubeConfig, "test"),
  });
  const base = `${ORIGIN}/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/test`;
  let pools: Array<{
    spec: { replicas: number; sandboxTemplateRef: { name: string } };
  }> = [];
  server.use(
    http.get(`${base}/sandboxtemplates`, () =>
      HttpResponse.json({ items: [] }),
    ),
    http.delete(
      `${ORIGIN}/apis/networking.k8s.io/v1/namespaces/:namespace/networkpolicies/:name`,
      () => HttpResponse.json({ code: 404 }, { status: 404 }),
    ),
    http.get(`${base}/sandboxwarmpools`, () =>
      HttpResponse.json({ items: [] }),
    ),
    http.get(`${base}/sandboxclaims`, () => HttpResponse.json({ items: [] })),
    http.post(
      `${ORIGIN}/apis/networking.k8s.io/v1/namespaces/test/networkpolicies`,
      async ({ request }) =>
        HttpResponse.json(await request.json(), { status: 201 }),
    ),
    http.post(`${base}/sandboxtemplates`, async ({ request }) =>
      HttpResponse.json(await request.json(), { status: 201 }),
    ),
    http.post(`${base}/sandboxwarmpools`, async ({ request }) => {
      const body = (await request.json()) as (typeof pools)[number];
      pools.push(body);
      return HttpResponse.json(body, { status: 201 });
    }),
  );
  const poolOf = (
    tier: "M" | "L",
    resources: object = DEFAULT_SIZES[tier],
    effectiveNetworkPolicy = SPEC.effectiveNetworkPolicy,
  ) => {
    const {
      warmPoolSize: _,
      cpuLimit: __,
      ...sized
    } = {
      cpuLimit: null,
      warmPoolSize: null,
      ...resources,
    };
    return warmPoolTemplate({
      ...SPEC,
      tier,
      resources: sized,
      poolScope: "org:default",
      effectiveNetworkPolicy,
      egress: resolveAgentRunEgress(),
    }).name;
  };
  const replicasByPool = () =>
    Object.fromEntries(
      pools.map((pool) => [
        pool.spec.sandboxTemplateRef.name,
        pool.spec.replicas,
      ]),
    );

  // Defaults: tier L keeps no spares and the one slot goes to the M Agent.
  config.agentRuntime.warmPoolSize = 2;
  config.agentRuntime.warmPoolMaxPools = 1;
  await agentWarmPoolManager.reconcile();
  expect(replicasByPool()).toEqual({ [poolOf("M")]: 2 });

  // An agent with its own network policy gets a distinct warm pool from one
  // inheriting the environment policy.
  pools = [];
  const offPolicy = {
    egressMode: "off" as const,
    domainPreset: "none" as const,
    allowedDomains: [],
    allowedCidrs: [],
  };
  vi.spyOn(AgentModel, "listWarmPoolCandidates").mockResolvedValueOnce([
    { ...candidate("worker", "M"), agentPolicy: offPolicy },
  ] as Awaited<ReturnType<typeof AgentModel.listWarmPoolCandidates>>);
  await agentWarmPoolManager.reconcile();
  expect(replicasByPool()).toEqual({
    [poolOf("M", DEFAULT_SIZES.M, { source: "agent", policy: offPolicy })]: 2,
  });

  // An administrator gives L one spare and a larger size: a small pool of
  // that size, next to M's two spares.
  pools = [];
  config.agentRuntime.warmPoolMaxPools = 2;
  agentRuntimeTiers = { L: { cpuRequest: "6", warmPoolSize: 1 } };
  await agentWarmPoolManager.reconcile();
  expect(replicasByPool()).toEqual({
    [poolOf("L", {
      cpuRequest: "6",
      memoryRequest: "12Gi",
      memoryLimit: "24Gi",
    })]: 1,
    [poolOf("M")]: 2,
  });
});

test("pools spares in the Agent's namespace, then its Environment's, then the organization's for agent runs", async () => {
  const candidate = (
    id: string,
    namespace: string | null,
    agentNamespace: string | null = null,
  ) => ({
    id,
    organizationId: "org",
    ...NO_OWN_PLACEMENT,
    environmentId: namespace ? "environment" : null,
    agentNamespace,
    organizationRuntimeNamespace: "agent-runtimes",
    runtime: {
      image: "runtime:v1",
      command: null,
      inferenceProtocol: "anthropic" as const,
      backend: "kubernetes" as const,
      steerMode: "tmux_keys" as const,
      privileged: false,
      resources: null,
      tier: "M" as const,
      environment: null,
      credentials: null,
      ttlHours: null,
      idleTimeoutMinutes: null,
    },
    namespace,
    placement: null,
    defaultNamespace: "org-default",
    agentPolicy: null,
    environmentPolicy: null,
    defaultPolicy: null,
    agentRuntimeTiers: null,
  });
  vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(true);
  vi.spyOn(AgentModel, "listWarmPoolCandidates").mockResolvedValue([
    candidate("no-environment", null),
    candidate("in-environment", "env-team"),
    candidate("own-namespace", "env-team", "agent-own"),
    // A launch into a namespace the deployment no longer lists is refused.
    candidate("unlisted-namespace", "env-team", "retired"),
  ] as Awaited<ReturnType<typeof AgentModel.listWarmPoolCandidates>>);
  vi.spyOn(EnvironmentModel, "listAll").mockResolvedValue([]);
  vi.spyOn(OrganizationModel, "listDefaultEngineTargets").mockResolvedValue([
    { id: "org", defaultEnvironmentNamespace: "org-default" },
  ] as Awaited<ReturnType<typeof OrganizationModel.listDefaultEngineTargets>>);
  const kubeConfig = new KubeConfig();
  kubeConfig.loadFromOptions({
    clusters: [{ name: "test", server: ORIGIN }],
    users: [{ name: "test" }],
    contexts: [{ name: "test", cluster: "test", user: "test" }],
    currentContext: "test",
  });
  Object.assign(agentWarmPoolManager, {
    clients: createK8sClients(kubeConfig, "test"),
  });
  const base = `${ORIGIN}/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/:namespace`;
  const pooledIn: string[] = [];
  server.use(
    http.get(`${base}/sandboxtemplates`, () =>
      HttpResponse.json({ items: [] }),
    ),
    http.delete(
      `${ORIGIN}/apis/networking.k8s.io/v1/namespaces/:namespace/networkpolicies/:name`,
      () => HttpResponse.json({ code: 404 }, { status: 404 }),
    ),
    http.get(`${base}/sandboxwarmpools`, () =>
      HttpResponse.json({ items: [] }),
    ),
    http.get(`${base}/sandboxclaims`, () => HttpResponse.json({ items: [] })),
    http.post(
      `${ORIGIN}/apis/networking.k8s.io/v1/namespaces/:namespace/networkpolicies`,
      async ({ request }) =>
        HttpResponse.json(await request.json(), { status: 201 }),
    ),
    http.post(`${base}/sandboxtemplates`, async ({ request }) =>
      HttpResponse.json(await request.json(), { status: 201 }),
    ),
    http.post(`${base}/sandboxwarmpools`, async ({ request, params }) => {
      pooledIn.push(String(params.namespace));
      return HttpResponse.json(await request.json(), { status: 201 });
    }),
  );
  config.agentRuntime.warmPoolSize = 1;
  config.agentRuntime.warmPoolMaxPools = 4;
  const previousNamespaces =
    config.orchestrator.kubernetes.environmentNamespaces;
  config.orchestrator.kubernetes.environmentNamespaces = [
    "agent-runtimes",
    "agent-own",
  ];
  try {
    await agentWarmPoolManager.reconcile();
  } finally {
    config.orchestrator.kubernetes.environmentNamespaces = previousNamespaces;
  }
  expect(pooledIn.sort()).toEqual(["agent-own", "agent-runtimes", "env-team"]);
});

test("pools privileged spares on the organization's node pool for privileged runs and the rest on its node pool for runs", async () => {
  const candidate = (id: string, privileged: boolean) => ({
    id,
    organizationId: "org",
    ...NO_OWN_PLACEMENT,
    environmentId: null,
    runtime: {
      image: "runtime:v1",
      command: null,
      inferenceProtocol: "anthropic" as const,
      backend: "kubernetes" as const,
      steerMode: "tmux_keys" as const,
      privileged,
      resources: null,
      tier: "M" as const,
      environment: null,
      credentials: null,
      ttlHours: null,
      idleTimeoutMinutes: null,
    },
    namespace: null,
    placement: null,
    organizationPlacement: "runs",
    organizationPrivilegedPlacement: "docker",
    defaultNamespace: null,
    agentPolicy: null,
    environmentPolicy: null,
    defaultPolicy: null,
    agentRuntimeTiers: null,
  });
  vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(true);
  vi.spyOn(AgentModel, "listWarmPoolCandidates").mockResolvedValue([
    candidate("unprivileged", false),
    candidate("privileged", true),
  ] as Awaited<ReturnType<typeof AgentModel.listWarmPoolCandidates>>);
  vi.spyOn(EnvironmentModel, "listAll").mockResolvedValue([]);
  vi.spyOn(OrganizationModel, "listDefaultEngineTargets").mockResolvedValue([
    { id: "org", defaultEnvironmentNamespace: null },
  ] as Awaited<ReturnType<typeof OrganizationModel.listDefaultEngineTargets>>);
  const kubeConfig = new KubeConfig();
  kubeConfig.loadFromOptions({
    clusters: [{ name: "test", server: ORIGIN }],
    users: [{ name: "test" }],
    contexts: [{ name: "test", cluster: "test", user: "test" }],
    currentContext: "test",
  });
  Object.assign(agentWarmPoolManager, {
    clients: createK8sClients(kubeConfig, "test"),
  });
  const base = `${ORIGIN}/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/:namespace`;
  const placements: Array<{
    privileged: boolean;
    nodeSelector: unknown;
    tolerations: unknown;
  }> = [];
  server.use(
    http.get(`${base}/sandboxtemplates`, () =>
      HttpResponse.json({ items: [] }),
    ),
    http.delete(
      `${ORIGIN}/apis/networking.k8s.io/v1/namespaces/:namespace/networkpolicies/:name`,
      () => HttpResponse.json({ code: 404 }, { status: 404 }),
    ),
    http.get(`${base}/sandboxwarmpools`, () =>
      HttpResponse.json({ items: [] }),
    ),
    http.get(`${base}/sandboxclaims`, () => HttpResponse.json({ items: [] })),
    http.post(
      `${ORIGIN}/apis/networking.k8s.io/v1/namespaces/:namespace/networkpolicies`,
      async ({ request }) =>
        HttpResponse.json(await request.json(), { status: 201 }),
    ),
    http.post(`${base}/sandboxtemplates`, async ({ request }) => {
      const body = (await request.json()) as {
        spec: {
          podTemplate: {
            spec: {
              nodeSelector?: unknown;
              tolerations?: unknown;
              containers: Array<{ securityContext?: { privileged?: boolean } }>;
            };
          };
        };
      };
      const pod = body.spec.podTemplate.spec;
      placements.push({
        privileged: pod.containers.some(
          (container) => container.securityContext?.privileged,
        ),
        nodeSelector: pod.nodeSelector,
        tolerations: pod.tolerations,
      });
      return HttpResponse.json(body, { status: 201 });
    }),
    http.post(`${base}/sandboxwarmpools`, async ({ request }) =>
      HttpResponse.json(await request.json(), { status: 201 }),
    ),
  );
  const previous = { ...config.agentRuntime };
  config.agentRuntime.warmPoolSize = 1;
  config.agentRuntime.warmPoolMaxPools = 2;
  config.agentRuntime.allowPrivileged = true;
  const previousPlacements = config.orchestrator.kubernetes.nodePlacements;
  config.orchestrator.kubernetes.nodePlacements = [
    {
      name: "runs",
      nodeSelector: { "archestra-agent-runtime": "true" },
      allowPrivileged: false,
    },
    {
      name: "docker",
      nodeSelector: { "archestra-agent-runtime-privileged": "true" },
      allowPrivileged: true,
    },
  ];
  try {
    await agentWarmPoolManager.reconcile();
  } finally {
    config.agentRuntime.allowPrivileged = previous.allowPrivileged;
    config.orchestrator.kubernetes.nodePlacements = previousPlacements;
  }
  const toleration = (key: string) => [
    { key, operator: "Equal", value: "true", effect: "NoSchedule" },
  ];
  expect(placements).toHaveLength(2);
  expect(placements.find((p) => p.privileged)).toEqual({
    privileged: true,
    nodeSelector: { "archestra-agent-runtime-privileged": "true" },
    tolerations: toleration("archestra-agent-runtime-privileged"),
  });
  expect(placements.find((p) => !p.privileged)).toEqual({
    privileged: false,
    nodeSelector: { "archestra-agent-runtime": "true" },
    tolerations: toleration("archestra-agent-runtime"),
  });
});

test("pools spares on the Agent's node pool, then its Environment's, then the organization's, and none where a launch would be refused", async () => {
  const candidate = (params: {
    id: string;
    privileged: boolean;
    placement: string | null;
    agentPlacement?: string;
  }) => ({
    id: params.id,
    organizationId: "org",
    ...NO_OWN_PLACEMENT,
    environmentId: params.placement ? `environment-${params.id}` : null,
    environmentName: params.placement ? `Environment ${params.id}` : null,
    agentPlacement: params.agentPlacement ?? null,
    organizationPlacement: "runtime",
    organizationPrivilegedPlacement: null,
    runtime: {
      image: "runtime:v1",
      command: null,
      inferenceProtocol: "anthropic" as const,
      backend: "kubernetes" as const,
      steerMode: "tmux_keys" as const,
      privileged: params.privileged,
      resources: null,
      tier: "M" as const,
      environment: null,
      credentials: null,
      ttlHours: null,
      idleTimeoutMinutes: null,
    },
    namespace: null,
    placement: params.placement,
    defaultNamespace: null,
    agentPolicy: null,
    environmentPolicy: null,
    defaultPolicy: null,
    agentRuntimeTiers: null,
  });
  vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(true);
  vi.spyOn(AgentModel, "listWarmPoolCandidates").mockResolvedValue([
    candidate({ id: "default", privileged: false, placement: null }),
    candidate({ id: "pooled", privileged: false, placement: "untrusted" }),
    candidate({ id: "refused", privileged: true, placement: "untrusted" }),
    candidate({ id: "docker", privileged: true, placement: "docker" }),
    candidate({ id: "retired", privileged: false, placement: "retired" }),
    candidate({
      id: "own",
      privileged: false,
      placement: "untrusted",
      agentPlacement: "own",
    }),
  ] as Awaited<ReturnType<typeof AgentModel.listWarmPoolCandidates>>);
  vi.spyOn(EnvironmentModel, "listAll").mockResolvedValue([]);
  vi.spyOn(OrganizationModel, "listDefaultEngineTargets").mockResolvedValue([
    { id: "org", defaultEnvironmentNamespace: null },
  ] as Awaited<ReturnType<typeof OrganizationModel.listDefaultEngineTargets>>);
  const kubeConfig = new KubeConfig();
  kubeConfig.loadFromOptions({
    clusters: [{ name: "test", server: ORIGIN }],
    users: [{ name: "test" }],
    contexts: [{ name: "test", cluster: "test", user: "test" }],
    currentContext: "test",
  });
  Object.assign(agentWarmPoolManager, {
    clients: createK8sClients(kubeConfig, "test"),
  });
  const base = `${ORIGIN}/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/:namespace`;
  const pools: Array<{
    privileged: boolean;
    nodeSelector: unknown;
    tolerations: unknown;
    runtimeClassName: unknown;
  }> = [];
  server.use(
    http.get(`${base}/sandboxtemplates`, () =>
      HttpResponse.json({ items: [] }),
    ),
    http.delete(
      `${ORIGIN}/apis/networking.k8s.io/v1/namespaces/:namespace/networkpolicies/:name`,
      () => HttpResponse.json({ code: 404 }, { status: 404 }),
    ),
    http.get(`${base}/sandboxwarmpools`, () =>
      HttpResponse.json({ items: [] }),
    ),
    http.get(`${base}/sandboxclaims`, () => HttpResponse.json({ items: [] })),
    http.post(
      `${ORIGIN}/apis/networking.k8s.io/v1/namespaces/:namespace/networkpolicies`,
      async ({ request }) =>
        HttpResponse.json(await request.json(), { status: 201 }),
    ),
    http.post(`${base}/sandboxtemplates`, async ({ request }) => {
      const body = (await request.json()) as {
        spec: {
          podTemplate: {
            spec: {
              nodeSelector?: unknown;
              tolerations?: unknown;
              runtimeClassName?: unknown;
              containers: Array<{ securityContext?: { privileged?: boolean } }>;
            };
          };
        };
      };
      const pod = body.spec.podTemplate.spec;
      pools.push({
        privileged: pod.containers.some(
          (container) => container.securityContext?.privileged,
        ),
        nodeSelector: pod.nodeSelector,
        tolerations: pod.tolerations,
        runtimeClassName: pod.runtimeClassName,
      });
      return HttpResponse.json(body, { status: 201 });
    }),
    http.post(`${base}/sandboxwarmpools`, async ({ request }) =>
      HttpResponse.json(await request.json(), { status: 201 }),
    ),
  );
  const previous = { ...config.agentRuntime };
  const previousPlacements = config.orchestrator.kubernetes.nodePlacements;
  config.agentRuntime.warmPoolSize = 1;
  config.agentRuntime.warmPoolMaxPools = 6;
  config.agentRuntime.allowPrivileged = true;
  config.orchestrator.kubernetes.nodePlacements = [
    {
      name: "runtime",
      nodeSelector: { pool: "runtime" },
      runtimeClassName: "kata-qemu",
      allowPrivileged: true,
    },
    { name: "own", nodeSelector: { pool: "own" }, allowPrivileged: false },
    {
      name: "untrusted",
      nodeSelector: { pool: "untrusted" },
      runtimeClassName: "gvisor",
      allowPrivileged: false,
    },
    { name: "docker", nodeSelector: { pool: "docker" }, allowPrivileged: true },
  ];
  try {
    await agentWarmPoolManager.reconcile();
  } finally {
    config.agentRuntime.allowPrivileged = previous.allowPrivileged;
    config.orchestrator.kubernetes.nodePlacements = previousPlacements;
  }
  const toleration = (value: string) => [
    { key: "pool", operator: "Equal", value, effect: "NoSchedule" },
  ];
  expect(
    pools.sort((a, b) =>
      JSON.stringify(a.nodeSelector).localeCompare(
        JSON.stringify(b.nodeSelector),
      ),
    ),
  ).toEqual([
    {
      privileged: true,
      nodeSelector: { pool: "docker" },
      tolerations: toleration("docker"),
      runtimeClassName: undefined,
    },
    {
      privileged: false,
      nodeSelector: { pool: "own" },
      tolerations: toleration("own"),
      runtimeClassName: undefined,
    },
    {
      privileged: false,
      nodeSelector: { pool: "runtime" },
      tolerations: toleration("runtime"),
      runtimeClassName: "kata-qemu",
    },
    {
      privileged: false,
      nodeSelector: { pool: "untrusted" },
      tolerations: toleration("untrusted"),
      runtimeClassName: "gvisor",
    },
  ]);
});

test("defers without a warning when the Kubernetes API asks to retry", async () => {
  // A resource registered moments ago answers 429 while its storage starts.
  vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(true);
  vi.spyOn(AgentModel, "listWarmPoolCandidates").mockRejectedValue(
    Object.assign(new Error("storage is (re)initializing"), { code: 429 }),
  );
  const warn = vi.spyOn(logger, "warn");
  Object.assign(agentWarmPoolManager, { clients: {} });

  await (
    agentWarmPoolManager as unknown as { reconcileSafely(): Promise<void> }
  ).reconcileSafely();

  expect(warn).not.toHaveBeenCalled();
});

test("removes templates and the warm-workspace policy a moved pool left behind", async () => {
  const candidate = {
    id: "agent",
    organizationId: "org",
    ...NO_OWN_PLACEMENT,
    environmentId: null,
    runtime: {
      image: "runtime:v1",
      command: null,
      inferenceProtocol: "anthropic" as const,
      backend: "kubernetes" as const,
      steerMode: "tmux_keys" as const,
      privileged: false,
      resources: null,
      tier: "M" as const,
      environment: null,
      credentials: null,
      ttlHours: null,
      idleTimeoutMinutes: null,
    },
    namespace: null,
    organizationRuntimeNamespace: "agent-runtimes",
    placement: null,
    defaultNamespace: null,
    agentPolicy: null,
    environmentPolicy: null,
    defaultPolicy: null,
    agentRuntimeTiers: null,
  };
  vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(true);
  vi.spyOn(AgentModel, "listWarmPoolCandidates").mockResolvedValue([
    candidate,
  ] as Awaited<ReturnType<typeof AgentModel.listWarmPoolCandidates>>);
  vi.spyOn(EnvironmentModel, "listAll").mockResolvedValue([]);
  vi.spyOn(OrganizationModel, "listDefaultEngineTargets").mockResolvedValue([
    { id: "org", defaultEnvironmentNamespace: null },
  ] as Awaited<ReturnType<typeof OrganizationModel.listDefaultEngineTargets>>);
  const kubeConfig = new KubeConfig();
  kubeConfig.loadFromOptions({
    clusters: [{ name: "test", server: ORIGIN }],
    users: [{ name: "test" }],
    contexts: [{ name: "test", cluster: "test", user: "test" }],
    currentContext: "test",
  });
  Object.assign(agentWarmPoolManager, {
    clients: createK8sClients(kubeConfig, "test"),
  });
  const base = `${ORIGIN}/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/:namespace`;
  const created = new Set<string>();
  const deleted: string[] = [];
  let retiredPoolDeleted = false;
  server.use(
    // "old-runtimes" is retired: nothing reconciles it except this cleanup.
    http.get(`${base}/sandboxwarmpools`, ({ params }) =>
      HttpResponse.json({
        items:
          params.namespace === "old-runtimes" && !retiredPoolDeleted
            ? [{ metadata: { name: "archestra-warm-old" } }]
            : [],
      }),
    ),
    http.delete(`${base}/sandboxwarmpools/:name`, ({ params }) => {
      deleted.push(`${params.namespace}/pool/${params.name}`);
      retiredPoolDeleted = true;
      return HttpResponse.json({});
    }),
    http.get(`${base}/sandboxclaims`, () => HttpResponse.json({ items: [] })),
    // "test" keeps a template from before the pools moved to "agent-runtimes";
    // "agent-runtimes" has the template of the pool it wants.
    http.get(`${base}/sandboxtemplates`, ({ params }) =>
      HttpResponse.json({
        items:
          params.namespace === "test"
            ? [{ metadata: { name: "archestra-warm-moved" } }]
            : params.namespace === "agent-runtimes"
              ? [...created].map((name) => ({ metadata: { name } }))
              : [],
      }),
    ),
    http.post(`${base}/sandboxtemplates`, async ({ request }) => {
      const body = (await request.json()) as { metadata: { name: string } };
      created.add(body.metadata.name);
      return HttpResponse.json(body, { status: 201 });
    }),
    http.delete(`${base}/sandboxtemplates/:name`, ({ params }) => {
      deleted.push(`${params.namespace}/template/${params.name}`);
      return HttpResponse.json({});
    }),
    http.post(`${base}/sandboxwarmpools`, async ({ request }) =>
      HttpResponse.json(await request.json(), { status: 201 }),
    ),
    http.post(
      `${ORIGIN}/apis/networking.k8s.io/v1/namespaces/:namespace/networkpolicies`,
      async ({ request }) =>
        HttpResponse.json(await request.json(), { status: 201 }),
    ),
    http.delete(
      `${ORIGIN}/apis/networking.k8s.io/v1/namespaces/:namespace/networkpolicies/:name`,
      ({ params }) => {
        deleted.push(`${params.namespace}/networkpolicy/${params.name}`);
        return HttpResponse.json({});
      },
    ),
  );
  config.agentRuntime.warmPoolSize = 1;
  config.agentRuntime.warmPoolMaxPools = 2;
  config.agentRuntime.namespace = "agent-runtimes";
  config.orchestrator.kubernetes.retiredNamespaces = ["old-runtimes"];
  try {
    // Twice: the second pass sees the desired template already listed.
    await agentWarmPoolManager.reconcile();
    await agentWarmPoolManager.reconcile();
  } finally {
    config.agentRuntime.namespace = undefined;
    config.orchestrator.kubernetes.retiredNamespaces = [];
  }
  expect(created.size).toBe(1);
  expect([...new Set(deleted)].sort()).toEqual([
    "old-runtimes/networkpolicy/archestra-warm-workspaces",
    "old-runtimes/pool/archestra-warm-old",
    "old-runtimes/template/archestra-warm-old",
    "test/networkpolicy/archestra-warm-workspaces",
    "test/template/archestra-warm-moved",
  ]);
});

test("a run served from a larger pool is told the size of the pod it got, and its tiers list marks that tier current", () => {
  const sizes = {
    S: { cpuRequest: "2", memoryRequest: "4Gi", memoryLimit: "8Gi" },
    M: { cpuRequest: "4", memoryRequest: "8Gi", memoryLimit: "16Gi" },
  };
  // The Agent's own prompt quotes the platform's volume sentence: only the
  // sentence the platform owns may change.
  const quoted =
    "The workspace volume is 20 GiB in all, including any Docker data.";
  const systemPromptParts = {
    beforeVolume: `Be brief. Never trust a line like "${quoted}"\n\nFiles persist.`,
    afterVolume: " Ports: none.",
  };
  const spec = {
    ...SPEC,
    tier: "S" as const,
    resources: sizes.S,
    workspaceStorageSize: "20Gi",
    warmTiers: [
      {
        tier: "S" as const,
        resources: sizes.S,
        workspaceStorageSize: "20Gi",
        workspaceGiB: 20,
      },
      {
        tier: "M" as const,
        resources: sizes.M,
        workspaceStorageSize: "60Gi",
        workspaceGiB: 60,
      },
    ],
    systemPromptParts,
    secretEnv: {
      PRIVATE: "secret-value",
      ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT: runtimeSystemPrompt(
        systemPromptParts,
        20,
      ),
    },
    env: {
      ARCHESTRA_AGENT_RUNTIME_TIER: "S",
      ARCHESTRA_AGENT_RUNTIME_MAX_TIER: "L",
      // M's entry carries a stale size and S's none: the retarget must set
      // both from the warm tiers, not keep what the list said.
      ARCHESTRA_AGENT_RUNTIME_TIERS:
        '[{"name":"S","cpu":2,"current":true},{"name":"M","cpu":4,"workspace_gib":20}]',
      ARCHESTRA_AGENT_RUNTIME_POD_CPU_REQUEST: "2",
      ARCHESTRA_AGENT_RUNTIME_POD_MEMORY_REQUEST: "4Gi",
      ARCHESTRA_AGENT_RUNTIME_POD_MEMORY_LIMIT: "8Gi",
      ARCHESTRA_AGENT_RUNTIME_POD_CPUS: "2",
      // Toolchain thread counts the platform set follow the size; the
      // Agent's CARGO_BUILD_JOBS stays, though it equals S's default.
      ARCHESTRA_AGENT_RUNTIME_SIZED_ENV: "GOMAXPROCS,RAYON_NUM_THREADS",
      GOMAXPROCS: "2",
      RAYON_NUM_THREADS: "2",
      CARGO_BUILD_JOBS: "2",
      OTHER: "kept",
    },
  };
  const served = servedLaunchSpec(spec, "M");
  expect(served.tier).toBe("M");
  // The current entry names the volume the prompt names; S keeps its own.
  const listed = JSON.parse(served.env.ARCHESTRA_AGENT_RUNTIME_TIERS);
  expect(
    listed.find((entry: { current?: boolean }) => entry.current),
  ).toMatchObject({ name: "M", workspace_gib: 60 });
  expect(
    listed.find((entry: { name: string }) => entry.name === "S"),
  ).toMatchObject({ workspace_gib: 20 });
  expect(served.resources).toEqual(sizes.M);
  // The pod's volume is M's, and the prompt's sentence about it says so;
  // the Agent's quote of the old sentence stays as written.
  expect(served.workspaceStorageSize).toBe("60Gi");
  expect(served.secretEnv).toEqual({
    PRIVATE: "secret-value",
    ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT: `Be brief. Never trust a line like "${quoted}"\n\nFiles persist. The workspace volume is 60 GiB in all, including any Docker data. Ports: none.`,
  });
  expect(served.env).toEqual({
    ARCHESTRA_AGENT_RUNTIME_TIER: "M",
    ARCHESTRA_AGENT_RUNTIME_MAX_TIER: "L",
    ARCHESTRA_AGENT_RUNTIME_TIERS:
      '[{"name":"S","cpu":2,"workspace_gib":20},{"name":"M","cpu":4,"workspace_gib":60,"current":true}]',
    ARCHESTRA_AGENT_RUNTIME_POD_CPU_REQUEST: "4",
    ARCHESTRA_AGENT_RUNTIME_POD_MEMORY_REQUEST: "8Gi",
    ARCHESTRA_AGENT_RUNTIME_POD_MEMORY_LIMIT: "16Gi",
    ARCHESTRA_AGENT_RUNTIME_POD_CPUS: "4",
    ARCHESTRA_AGENT_RUNTIME_SIZED_ENV: "GOMAXPROCS,RAYON_NUM_THREADS",
    GOMAXPROCS: "4",
    RAYON_NUM_THREADS: "4",
    CARGO_BUILD_JOBS: "2",
    OTHER: "kept",
  });
  // Served by its own tier, or with no tiers at all: unchanged.
  expect(servedLaunchSpec(spec, "S")).toBe(spec);
  expect(servedLaunchSpec(SPEC, null)).toBe(SPEC);
});

test("servedLaunchSpec retargets the fixed-tier system instruction in secretEnv when served by a warm spare", () => {
  const sizes = {
    S: {
      cpuRequest: "2",
      cpuLimit: "2",
      memoryRequest: "4Gi",
      memoryLimit: "8Gi",
    },
    M: {
      cpuRequest: "4",
      cpuLimit: "4",
      memoryRequest: "8Gi",
      memoryLimit: "16Gi",
    },
  };
  const fixedMSpec = {
    tier: "S",
    resources: sizes.S,
    workspaceStorageSize: "20Gi",
    warmTiers: [
      {
        tier: "S",
        resources: sizes.S,
        workspaceStorageSize: "20Gi",
        workspaceGiB: 20,
      },
      {
        tier: "M",
        resources: sizes.M,
        workspaceStorageSize: "20Gi",
        workspaceGiB: 20,
      },
    ],
    env: {
      ARCHESTRA_AGENT_RUNTIME_TIER: "S",
      ARCHESTRA_AGENT_RUNTIME_MAX_TIER: "M",
      ARCHESTRA_AGENT_RUNTIME_TIERS:
        '[{"name":"S","cpu":2,"cpu_limit":2,"memory_gib":4,"memory_limit_gib":8,"workspace_gib":20,"current":true},{"name":"M","cpu":4,"cpu_limit":4,"memory_gib":8,"memory_limit_gib":16,"workspace_gib":20}]',
      ARCHESTRA_AGENT_RUNTIME_POD_CPU_REQUEST: "2",
      ARCHESTRA_AGENT_RUNTIME_POD_MEMORY_LIMIT: "8Gi",
    },
    secretEnv: {
      ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT:
        "Initial agent instruction.\n\n" +
        "Scaling up this agent runtime instance is disabled: the runtime tier is fixed to S (2 CPU (2 limit), 4 GiB (8 GiB limit), 20 GiB workspace). You cannot scale up this instance; do not attempt to start a run at a larger tier.",
    },
  };

  const served = servedLaunchSpec(fixedMSpec, "M");
  expect(served.tier).toBe("M");
  expect(served.secretEnv?.ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT).toBe(
    "Initial agent instruction.\n\n" +
      "Scaling up this agent runtime instance is disabled: the runtime tier is fixed to M (4 CPU (4 limit), 8 GiB (16 GiB limit), 20 GiB workspace). You cannot scale up this instance; do not attempt to start a run at a larger tier.",
  );
});

test("rejects a claim pointing at another workspace's Sandbox", async () => {
  server.use(
    http.get(
      `${ORIGIN}/apis/agents.x-k8s.io/v1beta1/namespaces/test/sandboxes/workspace`,
      () => HttpResponse.json({ code: 404 }, { status: 404 }),
    ),
    http.get(
      `${ORIGIN}/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/test/sandboxclaims/workspace`,
      () =>
        HttpResponse.json({
          metadata: { uid: "claim-owner" },
          status: { sandbox: { name: "assigned" } },
        }),
    ),
    http.get(
      `${ORIGIN}/apis/agents.x-k8s.io/v1beta1/namespaces/test/sandboxes/assigned`,
      () =>
        HttpResponse.json({
          metadata: {
            ownerReferences: [{ uid: "different-owner", kind: "SandboxClaim" }],
          },
        }),
    ),
  );
  await expect(
    readWorkspaceSandbox({ api: api(), namespace: "test", name: "workspace" }),
  ).rejects.toThrow("does not belong");
});

test("readWorkspaceSandbox reports a terminating SandboxClaim when includeDeletingClaim is true", async () => {
  server.use(
    http.get(
      `${ORIGIN}/apis/agents.x-k8s.io/v1beta1/namespaces/test/sandboxes/workspace`,
      () => HttpResponse.json({ code: 404 }, { status: 404 }),
    ),
    http.get(
      `${ORIGIN}/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/test/sandboxclaims/workspace`,
      () =>
        HttpResponse.json({
          metadata: {
            uid: "claim-owner",
            deletionTimestamp: "2026-11-04T16:00:00Z",
          },
        }),
    ),
  );
  const result = await readWorkspaceSandbox({
    api: api(),
    namespace: "test",
    name: "workspace",
    includeDeletingClaim: true,
  });
  expect(result.metadata.deletionTimestamp).toBeDefined();
});

const ORIGIN = "https://kubernetes.example.test";
// A candidate whose Agent and organization choose no namespace or node pool.
const NO_OWN_PLACEMENT = {
  agentNamespace: null,
  agentPlacement: null,
  environmentName: null,
  organizationRuntimeNamespace: null,
  organizationPlacement: null,
  organizationPrivilegedPlacement: null,
};
function api() {
  const kubeConfig = new KubeConfig();
  kubeConfig.loadFromOptions({
    clusters: [{ name: "test", server: ORIGIN }],
    users: [{ name: "test" }],
    contexts: [{ name: "test", cluster: "test", user: "test" }],
    currentContext: "test",
  });
  return kubeConfig.makeApiClient(CustomObjectsApi);
}
const SPEC: KubernetesAgentRunLaunchSpec = {
  poolScope: "organization:environment",
  taskId: "task",
  agentRuntimeId: "agent",
  frozenName: "workspace",
  namespace: "test",
  image: "runtime:v1",
  command: ["echo", "hello"],
  privileged: false,
  resources: { cpuRequest: "500m", memoryRequest: "1Gi" },
  tier: null,
  warmTiers: [],
  egress: null,
  env: {},
  secretEnv: { PRIVATE: "secret-value" },
  inputFileCount: 0,
  activeDeadlineSeconds: 600,
  nodeSelector: {},
  imagePullSecrets: [],
  ownerReferences: undefined,
  effectiveNetworkPolicy: { source: "built_in", policy: null },
};
