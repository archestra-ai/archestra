import type * as k8s from "@kubernetes/client-node";
import { afterEach, beforeEach, expect, test } from "vitest";
import config from "@/config";
import type { NodePool } from "@/types/node-pool";
import {
  applyNodePool,
  assertNodePoolDeclared,
  chooseAgentRunNodePool,
  chooseMcpServerNodePool,
  resolveNodePool,
} from "./environment-node-pool";

const UNTRUSTED: NodePool = {
  name: "untrusted",
  nodeSelector: { pool: "untrusted" },
  runtimeClassName: "gvisor",
  allowPrivileged: false,
};

let previous: NodePool[];

beforeEach(() => {
  previous = config.orchestrator.kubernetes.nodePools;
  config.orchestrator.kubernetes.nodePools = [UNTRUSTED];
});

afterEach(() => {
  config.orchestrator.kubernetes.nodePools = previous;
});

test("nothing chosen keeps the deployment's scheduling", () => {
  expect(chooseAgentRunNodePool({ privileged: false })).toBeNull();
  expect(
    chooseMcpServerNodePool({
      environment: { name: "Staging", nodePool: null },
      organization: { mcpServerNodePool: null },
    }),
  ).toBeNull();
  expect(resolveNodePool(null)).toBeNull();
});

test("an agent run takes the agent's node pool, then its environment's, then the organization's", () => {
  const organization = {
    agentRuntimeNodePool: "runs",
    agentRuntimePrivilegedNodePool: "docker",
  };
  const environment = { name: "Public", nodePool: "untrusted" };
  expect(
    chooseAgentRunNodePool({
      privileged: false,
      agentNodePool: "own",
      environment,
      organization,
    }),
  ).toEqual({ from: "agent", name: "own" });
  expect(
    chooseAgentRunNodePool({
      privileged: true,
      environment,
      organization,
    }),
  ).toEqual({
    from: "environment",
    name: "untrusted",
    environmentName: "Public",
  });
  expect(
    chooseAgentRunNodePool({
      privileged: false,
      environment: { name: "Staging", nodePool: null },
      organization,
    }),
  ).toEqual({ from: "organization", name: "runs" });
});

test("a privileged run takes the organization's node pool for privileged runs, or else the one for all runs", () => {
  expect(
    chooseAgentRunNodePool({
      privileged: true,
      organization: {
        agentRuntimeNodePool: "runs",
        agentRuntimePrivilegedNodePool: "docker",
      },
    }),
  ).toEqual({ from: "organization", name: "docker" });
  expect(
    chooseAgentRunNodePool({
      privileged: true,
      organization: {
        agentRuntimeNodePool: "runs",
        agentRuntimePrivilegedNodePool: null,
      },
    }),
  ).toEqual({ from: "organization", name: "runs" });
});

test("an MCP server takes its environment's node pool, then the organization's", () => {
  const organization = { mcpServerNodePool: "servers" };
  expect(
    chooseMcpServerNodePool({
      environment: { name: "Public", nodePool: "untrusted" },
      organization,
    }),
  ).toEqual({
    from: "environment",
    name: "untrusted",
    environmentName: "Public",
  });
  expect(chooseMcpServerNodePool({ organization })).toEqual({
    from: "organization",
    name: "servers",
  });
});

test("a chosen node pool resolves to the declared node pool", () => {
  expect(resolveNodePool({ from: "agent", name: "untrusted" })).toEqual(
    UNTRUSTED,
  );
});

test("a node pool that is no longer declared is refused, not run on the default nodes", () => {
  expect(() =>
    resolveNodePool({
      from: "environment",
      name: "retired",
      environmentName: "Public",
    }),
  ).toThrow(
    expect.objectContaining({
      statusCode: 409,
      message: expect.stringMatching(/"Public".*"retired"/),
    }),
  );
  for (const from of ["agent", "organization"] as const) {
    expect(() => resolveNodePool({ from, name: "retired" })).toThrow(
      expect.objectContaining({
        statusCode: 409,
        message: expect.stringContaining('"retired"'),
      }),
    );
  }
});

test("only a declared node pool, or none, can be saved on an environment", () => {
  expect(() => assertNodePoolDeclared(null)).not.toThrow();
  expect(() => assertNodePoolDeclared(undefined)).not.toThrow();
  expect(() => assertNodePoolDeclared("untrusted")).not.toThrow();
  expect(() => assertNodePoolDeclared("elsewhere")).toThrow(
    expect.objectContaining({
      statusCode: 400,
      message: expect.stringMatching(/"elsewhere".*untrusted/),
    }),
  );
});

test("a pod gets the node pool's selector, a matching toleration per entry and its RuntimeClass", () => {
  const pod: k8s.V1PodSpec = { containers: [] };
  applyNodePool(pod, UNTRUSTED);
  expect(pod).toEqual({
    containers: [],
    nodeSelector: { pool: "untrusted" },
    tolerations: [
      {
        key: "pool",
        operator: "Equal",
        value: "untrusted",
        effect: "NoSchedule",
      },
    ],
    runtimeClassName: "gvisor",
  });
});

test("a pod's own scheduling stays beside the node pool, which wins on a shared selector key", () => {
  const own = { key: "gpu", operator: "Exists", effect: "NoSchedule" };
  const pod: k8s.V1PodSpec = {
    containers: [],
    nodeSelector: { pool: "shared", zone: "a" },
    tolerations: [own],
    runtimeClassName: "kata-qemu",
  };
  applyNodePool(pod, {
    name: "plain",
    nodeSelector: { pool: "untrusted" },
    allowPrivileged: false,
  });
  expect(pod.nodeSelector).toEqual({ pool: "untrusted", zone: "a" });
  expect(pod.tolerations).toEqual([
    own,
    {
      key: "pool",
      operator: "Equal",
      value: "untrusted",
      effect: "NoSchedule",
    },
  ]);
  // A node pool without a RuntimeClass leaves the pod's own.
  expect(pod.runtimeClassName).toBe("kata-qemu");

  // Applying it again adds no second copy of the toleration.
  applyNodePool(pod, {
    name: "plain",
    nodeSelector: { pool: "untrusted" },
    allowPrivileged: false,
  });
  expect(pod.tolerations).toHaveLength(2);
});
