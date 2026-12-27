import type * as k8s from "@kubernetes/client-node";
import { afterEach, beforeEach, expect, test } from "vitest";
import config from "@/config";
import type { NodePlacement } from "@/types/node-placement";
import {
  applyNodePlacement,
  assertNodePlacementDeclared,
  resolveEnvironmentNodePlacement,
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

test("an environment without a node pool keeps the deployment's scheduling", () => {
  expect(resolveEnvironmentNodePlacement(null)).toBeNull();
  expect(
    resolveEnvironmentNodePlacement({ name: "Staging", placement: null }),
  ).toBeNull();
});

test("an environment's node pool resolves to the declared placement", () => {
  expect(
    resolveEnvironmentNodePlacement({ name: "Public", placement: "untrusted" }),
  ).toEqual(UNTRUSTED);
});

test("an environment whose node pool is no longer declared is refused, not run on the default nodes", () => {
  expect(() =>
    resolveEnvironmentNodePlacement({ name: "Public", placement: "retired" }),
  ).toThrow(
    expect.objectContaining({
      statusCode: 409,
      message: expect.stringMatching(/"Public".*"retired"/),
    }),
  );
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
