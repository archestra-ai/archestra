// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.

import { getAgentCatalogImages } from "@archestra/shared";
import { KubeConfig, type V1DaemonSet } from "@kubernetes/client-node";
import { HttpResponse, http } from "msw";
import { beforeEach, expect, test, vi } from "vitest";
import config from "@/config";
import { AgentModel, OrganizationModel } from "@/models";
import { useMswServer } from "@/test/msw";
import { agentImagePrefetcher } from "./image-prefetch.ee";
import { agentSandboxApi } from "./sandbox-api";

vi.mock("@/k8s/shared", async (original) => ({
  ...(await original<typeof import("@/k8s/shared")>()),
  loadKubeConfig: () => {
    const kubeConfig = new KubeConfig();
    kubeConfig.loadFromOptions({
      clusters: [{ name: "test", server: "https://kubernetes.example.test" }],
      users: [{ name: "test" }],
      contexts: [{ name: "test", cluster: "test", user: "test" }],
      currentContext: "test",
    });
    return { kubeConfig, namespace: "prefetch-tests" };
  },
}));
const server = useMswServer();
const API =
  "https://kubernetes.example.test/apis/apps/v1/namespaces/prefetch-tests/daemonsets";
let fleet: Map<string, V1DaemonSet>;
let writes: number;
beforeEach(() => {
  vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(true);
  config.enterpriseFeatures.core = true;
  config.agentRuntime.catalogImages = getAgentCatalogImages({
    registry: "registry.example.test",
    tag: "v1",
  });
  config.orchestrator.kubernetes.nodePlacements = [
    { name: "runs", nodeSelector: { runtime: "true" }, allowPrivileged: false },
    { name: "other", nodeSelector: { other: "true" }, allowPrivileged: false },
  ];
  vi.spyOn(OrganizationModel, "listAgentRuntimePlacements").mockResolvedValue([
    "runs",
  ]);
  config.agentRuntime.imagePrefetchEnabled = true;
  config.agentRuntime.imagePrefetchScope = "all";
  config.orchestrator.kubernetes.helmReleaseName = "test-release";
  config.orchestrator.kubernetes.runtimeOwnerRoleName = undefined;
  fleet = new Map();
  writes = 0;
  server.use(
    http.get(API, () => HttpResponse.json({ items: [...fleet.values()] })),
    http.get(
      "https://kubernetes.example.test/api/v1/namespaces/prefetch-tests/serviceaccounts/default",
      () =>
        HttpResponse.json({ imagePullSecrets: [{ name: "private-registry" }] }),
    ),
    http.post(API, async ({ request }) => {
      const body = (await request.json()) as V1DaemonSet;
      writes++;
      // A pending/failed pull does not block reconciliation of the other images.
      body.status = {
        currentNumberScheduled: 1,
        desiredNumberScheduled: 1,
        numberMisscheduled: 0,
        numberReady: 0,
      };
      fleet.set(body.metadata?.name ?? "", body);
      return HttpResponse.json(body);
    }),
    http.put(`${API}/:name`, async ({ request, params }) => {
      writes++;
      const body = (await request.json()) as V1DaemonSet;
      fleet.set(String(params.name), body);
      return HttpResponse.json(body);
    }),
    http.delete(`${API}/:name`, ({ params }) => {
      writes++;
      fleet.delete(String(params.name));
      return HttpResponse.json({});
    }),
  );
});

test("warms the catalog and the credential sidecar on the organization's node pool for agent runs, skips unchanged writes, and removes obsolete versions", async () => {
  await agentImagePrefetcher.reconcile();
  expect(fleet.size).toBe(
    Object.keys(config.agentRuntime.catalogImages).length + 1,
  );
  for (const ds of fleet.values()) {
    expect(ds.spec?.template.spec).toMatchObject({
      automountServiceAccountToken: false,
      nodeSelector: { runtime: "true" },
      tolerations: [
        {
          key: "runtime",
          value: "true",
          operator: "Equal",
          effect: "NoSchedule",
        },
      ],
      imagePullSecrets: [{ name: "private-registry" }],
    });
    expect(ds.spec?.template.spec?.initContainers?.[1]).toMatchObject({
      imagePullPolicy: "IfNotPresent",
      command: ["/prepull/true"],
    });
  }
  const initialWrites = writes;
  await agentImagePrefetcher.reconcile();
  expect(writes).toBe(initialWrites);
  config.agentRuntime.catalogImages = getAgentCatalogImages({
    registry: "registry.example.test",
    tag: "v2",
  });
  await agentImagePrefetcher.reconcile();
  expect(
    [...fleet.values()]
      .map((ds) => ds.spec?.template.spec?.initContainers?.[1].image)
      .sort(),
  ).toEqual(
    [
      config.agentRuntime.egressImage,
      ...Object.values(config.agentRuntime.catalogImages),
    ].sort(),
  );
  // The catalog moved and the sidecar did not: only the catalog is rewritten.
  expect(writes).toBe(initialWrites + 2 * (initialWrites - 1));
});

test("a transient API failure never breaks startup and a later pass retries", async () => {
  server.use(http.get(API, () => new HttpResponse(null, { status: 503 })));
  await expect(agentImagePrefetcher.reconcile()).resolves.toBeUndefined();
  expect(writes).toBe(0);
  server.use(http.get(API, () => HttpResponse.json({ items: [] })));
  await agentImagePrefetcher.reconcile();
  expect(fleet.size).toBe(
    Object.keys(config.agentRuntime.catalogImages).length + 1,
  );
});

test("refreshes floating catalog images when the stable platform version advances", async () => {
  const originalVersion = config.api.version;
  config.agentRuntime.catalogImages = getAgentCatalogImages({
    registry: "registry.example.test",
    tag: "latest",
  });
  config.api.version = "1.3.65";
  try {
    await agentImagePrefetcher.reconcile();
    const claudeImage = config.agentRuntime.catalogImages["claude-code"];
    const before = [...fleet.values()].find((daemonSet) =>
      daemonSet.spec?.template.spec?.initContainers?.some(
        (container) => container.image === claudeImage,
      ),
    );
    expect(
      before?.spec?.template.spec?.initContainers?.[1]?.imagePullPolicy,
    ).toBe("Always");
    const previousFingerprint = before?.metadata?.annotations;

    config.api.version = "1.3.66";
    await agentImagePrefetcher.reconcile();
    const after = fleet.get(before?.metadata?.name ?? "");
    expect(after?.metadata?.annotations).not.toEqual(previousFingerprint);
    expect(
      after?.spec?.template.spec?.initContainers?.[1]?.imagePullPolicy,
    ).toBe("Always");
  } finally {
    config.api.version = originalVersion;
  }
});

test("does no cluster work until Agent Runtime is available", async () => {
  vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(false);
  await agentImagePrefetcher.reconcile();
  expect(writes).toBe(0);
});

test("disabled, it pulls nothing and removes the DaemonSets an earlier run created", async () => {
  await agentImagePrefetcher.reconcile();
  expect(fleet.size).toBeGreaterThan(0);
  config.agentRuntime.imagePrefetchEnabled = false;
  await agentImagePrefetcher.reconcile();
  expect(fleet.size).toBe(0);
});

test("in-use scope pulls only the catalog images some Agent launches, and the credential sidecar", async () => {
  const { codex, opencode } = config.agentRuntime.catalogImages;
  const { egressImage } = config.agentRuntime;
  config.agentRuntime.imagePrefetchScope = "in-use";
  vi.spyOn(AgentModel, "findRuntimeImages").mockResolvedValue([
    // Any tag of a maintained image launches as this release's.
    "registry.example.test/agent-codex:1.0.0-rc.1",
    opencode,
    // A custom image is not the catalog's to prefetch.
    "registry.example.test/my-agent:latest",
  ]);
  await agentImagePrefetcher.reconcile();
  expect(
    [...fleet.values()]
      .map((ds) => ds.spec?.template.spec?.initContainers?.[1].image)
      .sort(),
  ).toEqual([codex, opencode, egressImage].sort());

  // The last Agent on an image is deleted: its DaemonSet goes.
  vi.spyOn(AgentModel, "findRuntimeImages").mockResolvedValue([opencode]);
  await agentImagePrefetcher.reconcile();
  expect(
    [...fleet.values()]
      .map((ds) => ds.spec?.template.spec?.initContainers?.[1].image)
      .sort(),
  ).toEqual([opencode, egressImage].sort());
});

test("warms each distinct node pool organizations run agents on, and every node for one without a pool", async () => {
  vi.spyOn(OrganizationModel, "listAgentRuntimePlacements").mockResolvedValue([
    "runs",
    "other",
    null,
    // No longer declared: runs there are refused, so nothing is warmed.
    "retired",
  ]);
  await agentImagePrefetcher.reconcile();
  const images = Object.keys(config.agentRuntime.catalogImages).length + 1;
  expect(fleet.size).toBe(3 * images);
  expect(
    [
      ...new Set(
        [...fleet.values()].map((ds) =>
          JSON.stringify(ds.spec?.template.spec?.nodeSelector ?? {}),
        ),
      ),
    ].sort(),
  ).toEqual(['{"other":"true"}', '{"runtime":"true"}', "{}"]);
});
