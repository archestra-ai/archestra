import { afterEach, beforeEach, expect, test } from "vitest";
import config from "@/config";
import { resolveAgentRuntimeClassName } from "./node-placement";

let previous: string | undefined;

beforeEach(() => {
  previous = config.agentRuntime.runtimeClassName;
});

afterEach(() => {
  config.agentRuntime.runtimeClassName = previous;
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
