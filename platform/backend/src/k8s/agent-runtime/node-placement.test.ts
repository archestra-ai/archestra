import { afterEach, beforeEach, expect, test } from "vitest";
import config from "@/config";
import type { NodePlacement } from "@/types/node-placement";
import {
  resolveAgentRuntimeClassName,
  resolveAgentRuntimeNodeSelector,
} from "./node-placement";

let previous: Pick<
  typeof config.agentRuntime,
  "runtimeClassName" | "nodeSelector" | "privilegedNodeSelector"
>;

beforeEach(() => {
  previous = {
    runtimeClassName: config.agentRuntime.runtimeClassName,
    nodeSelector: config.agentRuntime.nodeSelector,
    privilegedNodeSelector: config.agentRuntime.privilegedNodeSelector,
  };
});

afterEach(() => {
  Object.assign(config.agentRuntime, previous);
});

const placement = (overrides: Partial<NodePlacement> = {}): NodePlacement => ({
  name: "untrusted",
  nodeSelector: { pool: "untrusted" },
  allowPrivileged: false,
  ...overrides,
});

test("a privileged run keeps a VM runtime's RuntimeClass", () => {
  for (const name of ["kata-vm-isolation", "kata-qemu", "microvm"]) {
    config.agentRuntime.runtimeClassName = name;
    expect(resolveAgentRuntimeClassName({ privileged: false })).toBe(name);
    expect(resolveAgentRuntimeClassName({ privileged: true })).toBe(name);
  }
});

test("a privileged run leaves out a gVisor RuntimeClass, which cannot host it", () => {
  for (const name of ["gvisor", "runsc", "GVisor-sandbox"]) {
    config.agentRuntime.runtimeClassName = name;
    expect(resolveAgentRuntimeClassName({ privileged: false })).toBe(name);
    expect(resolveAgentRuntimeClassName({ privileged: true })).toBeUndefined();
  }
});

test("no run gets a RuntimeClass when none is configured", () => {
  config.agentRuntime.runtimeClassName = undefined;
  expect(resolveAgentRuntimeClassName({ privileged: false })).toBeUndefined();
  expect(resolveAgentRuntimeClassName({ privileged: true })).toBeUndefined();
});

test("a run without a node placement uses the deployment-wide node pools", () => {
  config.agentRuntime.nodeSelector = { pool: "runtime" };
  config.agentRuntime.privilegedNodeSelector = { pool: "privileged" };
  for (const none of [undefined, null]) {
    expect(
      resolveAgentRuntimeNodeSelector({ privileged: false, placement: none }),
    ).toEqual({ pool: "runtime" });
    expect(
      resolveAgentRuntimeNodeSelector({ privileged: true, placement: none }),
    ).toEqual({ pool: "privileged" });
  }
});

test("a node placement's selector replaces both deployment-wide node pools", () => {
  config.agentRuntime.nodeSelector = { pool: "runtime" };
  config.agentRuntime.privilegedNodeSelector = { pool: "privileged" };
  for (const privileged of [false, true]) {
    expect(
      resolveAgentRuntimeNodeSelector({ privileged, placement: placement() }),
    ).toEqual({ pool: "untrusted" });
  }
});

test("a node placement's RuntimeClass replaces the deployment-wide one, even when it has none", () => {
  config.agentRuntime.runtimeClassName = "kata-qemu";
  expect(
    resolveAgentRuntimeClassName({
      privileged: false,
      placement: placement({ runtimeClassName: "gvisor" }),
    }),
  ).toBe("gvisor");
  expect(
    resolveAgentRuntimeClassName({ privileged: false, placement: placement() }),
  ).toBeUndefined();
});

test("a privileged run leaves out a node placement's gVisor RuntimeClass and keeps a VM one", () => {
  config.agentRuntime.runtimeClassName = undefined;
  expect(
    resolveAgentRuntimeClassName({
      privileged: true,
      placement: placement({
        runtimeClassName: "gvisor",
        allowPrivileged: true,
      }),
    }),
  ).toBeUndefined();
  expect(
    resolveAgentRuntimeClassName({
      privileged: true,
      placement: placement({
        runtimeClassName: "kata-qemu",
        allowPrivileged: true,
      }),
    }),
  ).toBe("kata-qemu");
});
