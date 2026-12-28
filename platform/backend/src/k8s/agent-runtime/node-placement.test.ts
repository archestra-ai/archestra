import { expect, test } from "vitest";
import type { NodePlacement } from "@/types/node-placement";
import {
  resolveAgentRuntimeClassName,
  resolveAgentRuntimeNodeSelector,
} from "./node-placement";

const placement = (overrides: Partial<NodePlacement> = {}): NodePlacement => ({
  name: "untrusted",
  nodeSelector: { pool: "untrusted" },
  allowPrivileged: false,
  ...overrides,
});

test("a run without a node pool is scheduled like any other pod", () => {
  expect(resolveAgentRuntimeNodeSelector({ placement: null })).toEqual({});
  for (const privileged of [false, true]) {
    expect(
      resolveAgentRuntimeClassName({ privileged, placement: null }),
    ).toBeUndefined();
  }
});

test("a run gets its node pool's selector and RuntimeClass", () => {
  expect(resolveAgentRuntimeNodeSelector({ placement: placement() })).toEqual({
    pool: "untrusted",
  });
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

test("a privileged run keeps a VM runtime's RuntimeClass", () => {
  for (const runtimeClassName of [
    "kata-vm-isolation",
    "kata-qemu",
    "microvm",
  ]) {
    expect(
      resolveAgentRuntimeClassName({
        privileged: true,
        placement: placement({ runtimeClassName, allowPrivileged: true }),
      }),
    ).toBe(runtimeClassName);
  }
});

test("a privileged run leaves out a gVisor RuntimeClass, which cannot host it", () => {
  for (const runtimeClassName of ["gvisor", "runsc", "GVisor-sandbox"]) {
    const pool = placement({ runtimeClassName, allowPrivileged: true });
    expect(
      resolveAgentRuntimeClassName({ privileged: false, placement: pool }),
    ).toBe(runtimeClassName);
    expect(
      resolveAgentRuntimeClassName({ privileged: true, placement: pool }),
    ).toBeUndefined();
  }
});
