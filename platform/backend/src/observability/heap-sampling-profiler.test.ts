import type { HeapProfiler } from "node:inspector";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  describeHeapProfile,
  heapSamplingProfiler,
} from "./heap-sampling-profiler";

vi.mock("@/logging");

const post = vi.hoisted(() => vi.fn());
const connect = vi.hoisted(() => vi.fn());
const disconnect = vi.hoisted(() => vi.fn());
vi.mock("node:inspector/promises", () => ({
  Session: class {
    connect = connect;
    disconnect = disconnect;
    post = post;
  },
}));

const MIB = 1024 * 1024;

function node(
  functionName: string,
  selfSize: number,
  children: HeapProfiler.SamplingHeapProfileNode[] = [],
): HeapProfiler.SamplingHeapProfileNode {
  return {
    callFrame: {
      functionName,
      scriptId: "1",
      url:
        functionName === "(root)" ? "" : "file:///app/backend/dist/server.mjs",
      lineNumber: 99,
      columnNumber: 4,
    },
    selfSize,
    children,
  };
}

const PROFILE = {
  head: node("(root)", 0, [
    node("handleRequest", 0, [
      node("parseBody", 40 * MIB),
      node("", 2.5 * MIB),
    ]),
    node("loadCache", 300 * MIB),
  ]),
  samples: [],
};

/** The inspector commands sent so far. */
function commands(): string[] {
  return post.mock.calls.map(([method]) => method);
}

describe("heapSamplingProfiler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    heapSamplingProfiler.reset();
    post.mockImplementation(async (method: string) =>
      method === "HeapProfiler.getSamplingProfile" ? { profile: PROFILE } : {},
    );
  });

  test("does nothing while memory use is below 70%", async () => {
    expect(await heapSamplingProfiler.observe(0.69)).toBeNull();

    expect(connect).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  test("starts sampling at 70% and takes a profile at 85% and every further 5%", async () => {
    expect(await heapSamplingProfiler.observe(0.7)).toBeNull();
    expect(commands()).toEqual([
      "HeapProfiler.enable",
      "HeapProfiler.startSampling",
    ]);
    expect(post).toHaveBeenCalledWith("HeapProfiler.startSampling", {
      samplingInterval: 512 * 1024,
    });

    expect(await heapSamplingProfiler.observe(0.8)).toBeNull();

    const first = await heapSamplingProfiler.observe(0.86);
    expect(first).toMatchObject({ usedPercent: 86 });
    expect(first?.lines[0]).toBe(
      "sampled live heap: 342.5MiB in 3 call stacks",
    );

    // Not again until another 5% is in use.
    expect(await heapSamplingProfiler.observe(0.9)).toBeNull();
    expect(await heapSamplingProfiler.observe(0.92)).toMatchObject({
      usedPercent: 92,
    });
  });

  test("stops sampling once memory use is back below 50%, and starts over", async () => {
    await heapSamplingProfiler.observe(0.9);
    await heapSamplingProfiler.observe(0.9);
    post.mockClear();

    // Between the thresholds it keeps sampling.
    expect(await heapSamplingProfiler.observe(0.6)).toBeNull();
    expect(post).not.toHaveBeenCalled();

    await heapSamplingProfiler.observe(0.49);
    expect(commands()).toEqual(["HeapProfiler.stopSampling"]);
    expect(disconnect).toHaveBeenCalledTimes(1);

    post.mockClear();
    await heapSamplingProfiler.observe(0.9);
    expect(commands()).toContain("HeapProfiler.startSampling");
    expect(await heapSamplingProfiler.observe(0.9)).not.toBeNull();
  });

  test("gives up for good where the inspector is unavailable", async () => {
    post.mockRejectedValue(new Error("Inspector is not available"));

    expect(await heapSamplingProfiler.observe(0.9)).toBeNull();
    post.mockClear();
    expect(await heapSamplingProfiler.observe(0.95)).toBeNull();

    expect(post).not.toHaveBeenCalled();
  });
});

describe("describeHeapProfile", () => {
  test("lists the call stacks holding the most memory, allocating function first", () => {
    expect(describeHeapProfile(PROFILE)).toEqual([
      "sampled live heap: 342.5MiB in 3 call stacks",
      "300MiB loadCache (server.mjs:100)",
      "40MiB parseBody (server.mjs:100) < handleRequest (server.mjs:100)",
      "2.5MiB (anonymous) (server.mjs:100) < handleRequest (server.mjs:100)",
    ]);
  });
});
