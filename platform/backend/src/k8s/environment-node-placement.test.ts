import type * as k8s from "@kubernetes/client-node";
import { afterEach, beforeEach, expect, test } from "vitest";
import config from "@/config";
import type { NodePlacement } from "@/types/node-placement";
import {
  applyNodePlacement,
  assertNodePlacementDeclared,
  chooseAgentRunNodePlacement,
  chooseMcpServerNodePlacement,
  resolveNodePlacement,
} from "./environment-node-placement";

const UNTRUSTED: NodePlacement = {
  name: "untrusted",
  nodeSelector: { pool: "untrusted" },
  runtimeClassName: "gvisor",
  allowPrivileged: false,
};

let previous: NodePlacement[];

beforeEach(() => {
  previous = config.orchestrator.kubernetes.nodePlacements;
  config.orchestrator.kubernetes.nodePlacements = [UNTRUSTED];
});

afterEach(() => {
  config.orchestrator.kubernetes.nodePlacements = previous;
});

test("nothing chosen keeps the deployment's scheduling", () => {
  expect(chooseAgentRunNodePlacement({ privileged: false })).toBeNull();
  expect(
    chooseMcpServerNodePlacement({
      environment: { name: "Staging", placement: null },
      organization: { mcpServerPlacement: null },
    }),
  ).toBeNull();
  expect(resolveNodePlacement(null)).toBeNull();
});

test("an agent run takes the agent's node pool, then its environment's, then the organization's", () => {
  const organization = {
    agentRuntimePlacement: "runs",
    agentRuntimePrivilegedPlacement: "docker",
  };
  const environment = { name: "Public", placement: "untrusted" };
  expect(
    chooseAgentRunNodePlacement({
      privileged: false,
      agentPlacement: "own",
      environment,
      organization,
    }),
  ).toEqual({ from: "agent", name: "own" });
  expect(
    chooseAgentRunNodePlacement({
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
    chooseAgentRunNodePlacement({
      privileged: false,
      environment: { name: "Staging", placement: null },
      organization,
    }),
  ).toEqual({ from: "organization", name: "runs" });
});

test("a privileged run takes the organization's node pool for privileged runs, or else the one for all runs", () => {
  expect(
    chooseAgentRunNodePlacement({
      privileged: true,
      organization: {
        agentRuntimePlacement: "runs",
        agentRuntimePrivilegedPlacement: "docker",
      },
    }),
  ).toEqual({ from: "organization", name: "docker" });
  expect(
    chooseAgentRunNodePlacement({
      privileged: true,
      organization: {
        agentRuntimePlacement: "runs",
        agentRuntimePrivilegedPlacement: null,
      },
    }),
  ).toEqual({ from: "organization", name: "runs" });
});

test("an MCP server takes its environment's node pool, then the organization's", () => {
  const organization = { mcpServerPlacement: "servers" };
  expect(
    chooseMcpServerNodePlacement({
      environment: { name: "Public", placement: "untrusted" },
      organization,
    }),
  ).toEqual({
    from: "environment",
    name: "untrusted",
    environmentName: "Public",
  });
  expect(chooseMcpServerNodePlacement({ organization })).toEqual({
    from: "organization",
    name: "servers",
  });
});

test("a chosen node pool resolves to the declared placement", () => {
  expect(resolveNodePlacement({ from: "agent", name: "untrusted" })).toEqual(
    UNTRUSTED,
  );
});

test("a node pool that is no longer declared is refused, not run on the default nodes", () => {
  expect(() =>
    resolveNodePlacement({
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
    expect(() => resolveNodePlacement({ from, name: "retired" })).toThrow(
      expect.objectContaining({
        statusCode: 409,
        message: expect.stringContaining('"retired"'),
      }),
    );
  }
});

test("only a declared node pool, or none, can be saved on an environment", () => {
  expect(() => assertNodePlacementDeclared(null)).not.toThrow();
  expect(() => assertNodePlacementDeclared(undefined)).not.toThrow();
  expect(() => assertNodePlacementDeclared("untrusted")).not.toThrow();
  expect(() => assertNodePlacementDeclared("elsewhere")).toThrow(
    expect.objectContaining({
      statusCode: 400,
      message: expect.stringMatching(/"elsewhere".*untrusted/),
    }),
  );
});

test("a pod gets the placement's selector, a matching toleration per entry and its RuntimeClass", () => {
  const pod: k8s.V1PodSpec = { containers: [] };
  applyNodePlacement(pod, UNTRUSTED);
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

test("a pod's own scheduling stays beside the placement, which wins on a shared selector key", () => {
  const own = { key: "gpu", operator: "Exists", effect: "NoSchedule" };
  const pod: k8s.V1PodSpec = {
    containers: [],
    nodeSelector: { pool: "shared", zone: "a" },
    tolerations: [own],
    runtimeClassName: "kata-qemu",
  };
  applyNodePlacement(pod, {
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
  // A placement without a RuntimeClass leaves the pod's own.
  expect(pod.runtimeClassName).toBe("kata-qemu");

  // Applying it again adds no second copy of the toleration.
  applyNodePlacement(pod, {
    name: "plain",
    nodeSelector: { pool: "untrusted" },
    allowPrivileged: false,
  });
  expect(pod.tolerations).toHaveLength(2);
});
