import type * as k8s from "@kubernetes/client-node";
import type { Attach, Exec, Log } from "@kubernetes/client-node";
import { vi } from "vitest";
import config from "@/config";
import { EnvironmentModel, InternalMcpCatalogModel } from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { McpServer } from "@/types";
import K8sDeployment, {
  fetchPlatformPodNodeSelector,
  fetchPlatformPodTolerations,
  resetPlatformNodeSelectorCache,
  resetPlatformTolerationsCache,
} from "./k8s-deployment";

const notFound = { statusCode: 404, code: 404, message: "not found" };

/** The platform's own pod, whose scheduling MCP servers inherit by default. */
const PLATFORM_POD = "archestra-platform-0";
const PLATFORM_TOLERATION = {
  key: "pool",
  operator: "Equal",
  value: "platform",
  effect: "NoSchedule",
};

describe("K8sDeployment node pool", () => {
  let organizationId: string;

  beforeEach(async ({ makeOrganization }) => {
    // An earlier test file in this worker may have read the platform pod
    // already, and tests here run in a shuffled order: start from an empty
    // cache, not from whatever that file left.
    resetPlatformNodeSelectorCache();
    resetPlatformTolerationsCache();
    organizationId = (await makeOrganization()).id;
    vi.stubEnv("POD_NAME", PLATFORM_POD);
    config.orchestrator.kubernetes.nodePools = [
      {
        name: "untrusted",
        nodeSelector: { pool: "untrusted" },
        runtimeClassName: "gvisor",
        allowPrivileged: false,
      },
    ];
  });

  // The platform pod's scheduling is cached for the process, which later
  // test files in this worker share: leave it empty for them too.
  afterEach(() => {
    resetPlatformNodeSelectorCache();
    resetPlatformTolerationsCache();
  });

  /**
   * Deploy a local MCP server of an environment against a cluster that has
   * nothing yet, and return the pod spec the platform asked it to create.
   */
  async function deployIn(params: {
    environment: { name: string; nodePool: string | null } | null;
    makeMcpServer: (overrides: { catalogId: string }) => Promise<McpServer>;
  }): Promise<k8s.V1PodSpec | undefined> {
    const environment = params.environment
      ? await EnvironmentModel.create({
          organizationId,
          ...params.environment,
        })
      : null;
    const catalogItem = await InternalMcpCatalogModel.create(
      {
        name: `issue-reader-${crypto.randomUUID().slice(0, 8)}`,
        serverType: "local",
        multitenant: false,
        environmentId: environment?.id ?? null,
        localConfig: { command: "node", arguments: ["server.js"] },
        scope: "org",
      },
      { organizationId },
    );
    const mcpServer = await params.makeMcpServer({ catalogId: catalogItem.id });
    const createNamespacedDeployment = vi.fn().mockResolvedValue({});
    const k8sApi = {
      readNamespacedPod: vi.fn(({ name }: { name: string }) =>
        name === PLATFORM_POD
          ? Promise.resolve({
              spec: {
                nodeSelector: { pool: "platform" },
                tolerations: [PLATFORM_TOLERATION],
                containers: [{ name: "archestra-platform" }],
              },
            })
          : Promise.reject(notFound),
      ),
      deleteNamespacedSecret: vi.fn().mockRejectedValue(notFound),
    } as unknown as k8s.CoreV1Api;
    // Read once at startup, as the runtime manager does.
    await fetchPlatformPodNodeSelector(k8sApi, "default");
    await fetchPlatformPodTolerations(k8sApi, "default");
    const deployment = new K8sDeployment({
      mcpServer,
      k8sApi,
      k8sRbacApi: {
        readNamespacedRole: vi.fn().mockRejectedValue(notFound),
      } as unknown as k8s.RbacAuthorizationV1Api,
      k8sAppsApi: {
        readNamespacedDeployment: vi.fn().mockRejectedValue(notFound),
        createNamespacedDeployment,
      } as unknown as k8s.AppsV1Api,
      k8sNetworkingApi: {
        createNamespacedNetworkPolicy: vi.fn().mockResolvedValue({}),
      } as unknown as k8s.NetworkingV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem,
    });
    await deployment.startOrCreateDeployment();
    return createNamespacedDeployment.mock.calls[0]?.[0].body.spec.template
      .spec;
  }

  test("a server in an environment with a node pool runs on it, not on the platform pod's nodes", async ({
    makeMcpServer,
  }) => {
    const pod = await deployIn({
      environment: { name: "Public", nodePool: "untrusted" },
      makeMcpServer,
    });
    expect(pod?.nodeSelector).toEqual({ pool: "untrusted" });
    expect(pod?.tolerations).toEqual([
      { ...PLATFORM_TOLERATION, value: "untrusted" },
    ]);
    expect(pod?.runtimeClassName).toBe("gvisor");
  });

  test("a server without an environment node pool inherits the platform pod's scheduling", async ({
    makeMcpServer,
  }) => {
    for (const environment of [null, { name: "Staging", nodePool: null }]) {
      const pod = await deployIn({ environment, makeMcpServer });
      expect(pod?.nodeSelector).toEqual({ pool: "platform" });
      expect(pod?.tolerations).toEqual([PLATFORM_TOLERATION]);
      expect(pod?.runtimeClassName).toBeUndefined();
    }
  });

  test("a server whose environment names an undeclared node pool is not deployed", async ({
    makeMcpServer,
  }) => {
    await expect(
      deployIn({
        environment: { name: "Public", nodePool: "retired" },
        makeMcpServer,
      }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/"Public".*"retired"/),
    });
  });
});
