import { expect, test } from "vitest";
import type { NodePool } from "@/types/node-pool";
import {
  resolveAgentRuntimeClassName,
  resolveAgentRuntimeNodeSelector,
} from "./node-pool";

const nodePool = (overrides: Partial<NodePool> = {}): NodePool => ({
  name: "untrusted",
  nodeSelector: { pool: "untrusted" },
  allowPrivileged: false,
  ...overrides,
});

test("a run without a node pool is scheduled like any other pod", () => {
  expect(resolveAgentRuntimeNodeSelector({ nodePool: null })).toEqual({});
  for (const privileged of [false, true]) {
    expect(
      resolveAgentRuntimeClassName({ privileged, nodePool: null }),
    ).toBeUndefined();
  }
});

test("a run gets its node pool's selector and RuntimeClass", () => {
  expect(resolveAgentRuntimeNodeSelector({ nodePool: nodePool() })).toEqual({
    pool: "untrusted",
  });
  expect(
    resolveAgentRuntimeClassName({
      privileged: false,
      nodePool: nodePool({ runtimeClassName: "gvisor" }),
    }),
  ).toBe("gvisor");
  expect(
    resolveAgentRuntimeClassName({ privileged: false, nodePool: nodePool() }),
  ).toBeUndefined();
});

test("a privileged run keeps a VM runtime's RuntimeClass", () => {
  for (const runtimeClassName of [
    "kata-vm-isolation",
    "kata-qemu",
    "microvm",
  ]) {
    expect(
      resolveAgentRuntimeClassName({
        privileged: true,
        nodePool: nodePool({ runtimeClassName, allowPrivileged: true }),
      }),
    ).toBe(runtimeClassName);
  }
});

test("a privileged run leaves out a gVisor RuntimeClass, which cannot host it", () => {
  for (const runtimeClassName of ["gvisor", "runsc", "GVisor-sandbox"]) {
    const pool = nodePool({ runtimeClassName, allowPrivileged: true });
    expect(
      resolveAgentRuntimeClassName({ privileged: false, nodePool: pool }),
    ).toBe(runtimeClassName);
    expect(
      resolveAgentRuntimeClassName({ privileged: true, nodePool: pool }),
    ).toBeUndefined();
  }
});
