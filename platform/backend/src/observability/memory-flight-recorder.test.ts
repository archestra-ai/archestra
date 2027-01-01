import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  describeMemorySample,
  memoryFlightRecorder,
} from "./memory-flight-recorder";

vi.mock("@/logging");

const observeHeap = vi.hoisted(() => vi.fn());
vi.mock("./heap-sampling-profiler", () => ({
  heapSamplingProfiler: { observe: observeHeap, stop: vi.fn() },
}));

// The record file and the control group files are externally-owned storage
// (the pod's temporary volume / the kernel).
const readFileMock = vi.hoisted(() => vi.fn());
const writeFileMock = vi.hoisted(() => vi.fn());
const renameMock = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", () => ({
  readFile: readFileMock,
  writeFile: writeFileMock,
  rename: renameMock,
}));

const RECORD_PATH = path.join(os.tmpdir(), "archestra-memory-samples.json");
const MIB = 1024 * 1024;

/** Files that exist; every other read fails as a missing file. */
function primeFs(files: Record<string, string>) {
  readFileMock.mockImplementation(async (file: string) => {
    if (file in files) return files[file];
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });
}

/** The record most recently written to the temporary file. */
function lastWrittenRecord() {
  const [, content] = writeFileMock.mock.calls.at(-1) ?? [];
  return JSON.parse(content);
}

describe("memoryFlightRecorder", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T10:00:00.000Z"));
    writeFileMock.mockResolvedValue(undefined);
    renameMock.mockResolvedValue(undefined);
    observeHeap.mockResolvedValue(null);
  });

  test("profiles the heap by how close the container is to its limit, page cache aside", async () => {
    primeFs({
      "/sys/fs/cgroup/memory.current": `${1900 * MIB}\n`,
      "/sys/fs/cgroup/memory.max": `${2000 * MIB}\n`,
      // 400 MiB of the usage is cache the kernel would give back.
      "/sys/fs/cgroup/memory.stat": `anon ${1450 * MIB}\nfile ${450 * MIB}\nshmem ${50 * MIB}\n`,
    });
    const profile = {
      at: "2026-01-01T10:00:00.000Z",
      usedPercent: 75,
      lines: ["sampled live heap: 10MiB in 1 call stacks"],
    };
    observeHeap.mockResolvedValueOnce(profile);

    await memoryFlightRecorder.start();

    expect(observeHeap).toHaveBeenCalledWith(0.75);
    expect(lastWrittenRecord().heapProfile).toEqual(profile);

    // No new profile at the next sample: the earlier one is kept.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(lastWrittenRecord().heapProfile).toEqual(profile);
  });

  afterEach(() => {
    memoryFlightRecorder.stop();
    vi.useRealTimers();
  });

  test("returns what the previous process recorded, then records its own", async () => {
    const previous = {
      processStartedAt: "2025-12-31T08:00:00.000Z",
      heapLimitMib: 1228,
      containerLimitMib: 2048,
      containerPeakMib: 2047,
      containerOomKills: 0,
      containerLimitHits: 12,
      workload: ["tasks running=0"],
      heapProfile: null,
      recent: [],
      trend: [],
    };
    primeFs({
      [RECORD_PATH]: JSON.stringify(previous),
      "/sys/fs/cgroup/memory.current": `${1500 * MIB}\n`,
      "/sys/fs/cgroup/memory.max": `${2048 * MIB}\n`,
      "/sys/fs/cgroup/memory.peak": `${1800 * MIB}\n`,
      "/sys/fs/cgroup/memory.stat": `anon ${1400 * MIB}\nfile ${80 * MIB}\nshmem ${5 * MIB}\nkernel ${20 * MIB}\n`,
      "/sys/fs/cgroup/memory.events":
        "low 0\nhigh 0\nmax 7\noom 1\noom_kill 1\n",
    });

    expect(await memoryFlightRecorder.start()).toEqual(previous);

    const record = lastWrittenRecord();
    expect(record.processStartedAt).toBe("2026-01-01T10:00:00.000Z");
    expect(record.containerLimitMib).toBe(2048);
    expect(record.containerPeakMib).toBe(1800);
    expect(record.containerOomKills).toBe(1);
    expect(record.containerLimitHits).toBe(7);
    expect(record.recent).toHaveLength(1);
    expect(record.recent[0]).toMatchObject({
      at: "2026-01-01T10:00:00.000Z",
      containerUsedMib: 1500,
      containerAnonMib: 1400,
      containerFileMib: 80,
      containerShmemMib: 5,
      containerKernelMib: 20,
    });
    expect(record.recent[0].rssMib).toBeGreaterThan(0);
    // Write-then-rename keeps the file readable through a kill mid-write.
    expect(writeFileMock.mock.calls[0][0]).toBe(`${RECORD_PATH}.tmp`);
    expect(renameMock).toHaveBeenCalledWith(`${RECORD_PATH}.tmp`, RECORD_PATH);
  });

  test("returns nothing for a record that cannot be read", async () => {
    primeFs({ [RECORD_PATH]: '{"recent": "not a list"' });

    expect(await memoryFlightRecorder.start()).toBeNull();
  });

  test("reads control group v1 and treats an unlimited group as no limit", async () => {
    primeFs({
      "/sys/fs/cgroup/memory/memory.usage_in_bytes": `${900 * MIB}\n`,
      "/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712\n",
      "/sys/fs/cgroup/memory/memory.stat": `cache ${100 * MIB}\nrss ${790 * MIB}\n`,
    });

    await memoryFlightRecorder.start();

    const record = lastWrittenRecord();
    expect(record.containerLimitMib).toBeNull();
    expect(record.recent[0]).toMatchObject({
      containerUsedMib: 900,
      containerAnonMib: 790,
      containerFileMib: 100,
    });
  });

  test("records process memory alone where there is no control group", async () => {
    primeFs({});

    await memoryFlightRecorder.start();

    expect(lastWrittenRecord().recent[0]).toMatchObject({
      containerUsedMib: null,
      containerAnonMib: null,
      containerFileMib: null,
    });
  });

  test("keeps five minutes in detail and a half-hourly trend", async () => {
    primeFs({});
    await memoryFlightRecorder.start();

    // 15-second samples for an hour and a bit.
    await vi.advanceTimersByTimeAsync(61 * 60_000);

    const record = lastWrittenRecord();
    expect(record.recent).toHaveLength(20);
    expect(record.recent.at(-1).at).toBe("2026-01-01T11:01:00.000Z");
    expect(record.trend.map((sample: { at: string }) => sample.at)).toEqual([
      "2026-01-01T10:00:00.000Z",
      "2026-01-01T10:30:00.000Z",
      "2026-01-01T11:00:00.000Z",
    ]);
  });

  test("records what the registered sources say the process is doing", async () => {
    primeFs({});
    let inFlight = 2;
    memoryFlightRecorder.registerWorkloadSource("requests", () => [
      `requests in flight=${inFlight}`,
    ]);
    memoryFlightRecorder.registerWorkloadSource("broken", () => {
      throw new Error("source failed");
    });
    await memoryFlightRecorder.start();
    expect(lastWrittenRecord().workload).toEqual(["requests in flight=2"]);

    inFlight = 9;
    await vi.advanceTimersByTimeAsync(15_000);

    // The latest sample's, and a failing source costs only its own lines.
    expect(lastWrittenRecord().workload).toEqual(["requests in flight=9"]);
  });

  test("a second start changes nothing", async () => {
    primeFs({});
    await memoryFlightRecorder.start();
    const writes = writeFileMock.mock.calls.length;

    expect(await memoryFlightRecorder.start()).toBeNull();
    expect(writeFileMock.mock.calls.length).toBe(writes);
  });

  test("a failed write does not stop later samples", async () => {
    primeFs({});
    writeFileMock.mockRejectedValueOnce(new Error("ENOSPC"));
    await memoryFlightRecorder.start();

    await vi.advanceTimersByTimeAsync(15_000);

    expect(lastWrittenRecord().recent).toHaveLength(2);
  });
});

describe("describeMemorySample", () => {
  test("puts a sample on one line, leaving out what could not be read", () => {
    const sample = {
      at: "2026-01-01T10:00:00.000Z",
      rssMib: 1900,
      heapUsedMib: 1100,
      heapTotalMib: 1200,
      externalMib: 40,
      arrayBuffersMib: 12,
      containerUsedMib: 2040,
      containerAnonMib: 1950,
      containerFileMib: 60,
      containerShmemMib: 2,
      containerKernelMib: 30,
      loopDelayP99Ms: 12,
      gcMs: 340,
      gcCount: 15,
    };

    expect(describeMemorySample(sample)).toBe(
      "2026-01-01T10:00:00.000Z rss=1900 heap=1100/1200 external=40 arrayBuffers=12 container=2040 anon=1950 file=60 shmem=2 kernel=30 loopDelayP99=12ms gc=340ms/15",
    );
    expect(
      describeMemorySample({
        ...sample,
        containerUsedMib: null,
        containerAnonMib: null,
        containerFileMib: null,
        containerShmemMib: null,
        containerKernelMib: null,
      }),
    ).toBe(
      "2026-01-01T10:00:00.000Z rss=1900 heap=1100/1200 external=40 arrayBuffers=12 loopDelayP99=12ms gc=340ms/15",
    );
  });
});
