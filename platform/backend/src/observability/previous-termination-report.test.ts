import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { reportAbnormalPreviousTermination } from "./previous-termination-report";

vi.mock("@/logging");

const captureExceptionSentry = vi.hoisted(() => vi.fn());
vi.mock("@sentry/node", () => ({
  captureException: captureExceptionSentry,
}));

// The service-account namespace file and the marker file are externally-owned
// storage (kubelet-projected volume / container-local tmp).
const readFileMock = vi.hoisted(() => vi.fn());
const writeFileMock = vi.hoisted(() => vi.fn());
const renameMock = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", () => ({
  readFile: readFileMock,
  writeFile: writeFileMock,
  rename: renameMock,
}));

const startRecorder = vi.hoisted(() => vi.fn());
vi.mock("./memory-flight-recorder", () => ({
  memoryFlightRecorder: { start: startRecorder },
  describeMemorySample: (sample: { at: string; rssMib: number }) =>
    `${sample.at} rss=${sample.rssMib}`,
}));

const readNamespacedPod = vi.hoisted(() => vi.fn());
const loadFromCluster = vi.hoisted(() => vi.fn());
vi.mock("@kubernetes/client-node", () => ({
  KubeConfig: class {
    loadFromCluster = loadFromCluster;
    makeApiClient() {
      return { readNamespacedPod };
    }
  },
  CoreV1Api: class {},
}));

const NAMESPACE_PATH =
  "/var/run/secrets/kubernetes.io/serviceaccount/namespace";
const MARKER_PATH = path.join(
  os.tmpdir(),
  "archestra-terminations-reported.json",
);

/** In-cluster namespace file present; marker file holds `markers` (or none). */
function primeFs(markers: string[] | null) {
  readFileMock.mockImplementation(async (file: string) => {
    if (file === NAMESPACE_PATH) {
      return "archestra\n";
    }
    if (file === MARKER_PATH && markers !== null) {
      return JSON.stringify(markers);
    }
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });
}

function podWithLastState(
  terminated:
    | {
        reason?: string;
        message?: string;
        exitCode: number;
        containerID?: string;
        startedAt?: string | null;
        finishedAt?: string | null;
      }
    | undefined,
  podStartTime?: string,
) {
  return {
    status: {
      startTime: podStartTime,
      containerStatuses: [
        {
          name: "archestra-platform",
          restartCount: terminated ? 2 : 0,
          lastState: terminated ? { terminated } : {},
        },
      ],
    },
  };
}

/**
 * What the kubelet writes for a container that used to run and that the
 * container runtime no longer knows: a placeholder exit code, no container id,
 * and Go zero times, which the Kubernetes API serializes as null.
 */
const LOST_CONTAINER = {
  reason: "ContainerStatusUnknown",
  message:
    "The container could not be located when the pod was deleted.  The container used to be Running",
  exitCode: 137,
  startedAt: null,
  finishedAt: null,
};

function memoryRecord(params: {
  processStartedAt: string;
  lastSampleAt: string;
}) {
  const sample = {
    at: params.lastSampleAt,
    rssMib: 1900,
    heapUsedMib: 1100,
    heapTotalMib: 1200,
    externalMib: 40,
    arrayBuffersMib: 12,
    containerUsedMib: 2040,
    containerAnonMib: 1950,
    containerFileMib: 60,
  };
  return {
    processStartedAt: params.processStartedAt,
    heapLimitMib: 1228,
    containerLimitMib: 2048,
    recent: [sample],
    trend: [sample],
  };
}

describe("reportAbnormalPreviousTermination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    writeFileMock.mockResolvedValue(undefined);
    renameMock.mockResolvedValue(undefined);
    startRecorder.mockResolvedValue(null);
  });

  test("attaches the memory history the killed process left behind", async () => {
    primeFs(null);
    startRecorder.mockResolvedValue(
      memoryRecord({
        processStartedAt: "2026-01-01T10:00:02.000Z",
        lastSampleAt: "2026-01-02T13:59:20.000Z",
      }),
    );
    readNamespacedPod.mockResolvedValue(
      podWithLastState({
        reason: "OOMKilled",
        exitCode: 137,
        containerID: "containerd://abc",
        startedAt: "2026-01-01T10:00:00.000Z",
        finishedAt: "2026-01-02T14:00:00.000Z",
      }),
    );

    await reportAbnormalPreviousTermination();

    const [, options] = captureExceptionSentry.mock.calls[0];
    expect(options.tags).toMatchObject({
      uptime: "24h_or_more",
      heap_limit_mib: "1228",
      memory_limit_mib: "2048",
    });
    expect(options.extra).toMatchObject({
      uptimeSeconds: 28 * 60 * 60,
      heapLimitMib: 1228,
      containerLimitMib: 2048,
      secondsFromLastSampleToExit: 40,
      memoryRecent: ["2026-01-02T13:59:20.000Z rss=1900"],
      memoryTrend: ["2026-01-02T13:59:20.000Z rss=1900"],
    });
  });

  test("leaves out a memory history recorded outside the terminated container's run", async () => {
    primeFs(null);
    // Recorded by a process that started after the container had ended: the
    // supervisor restarted the backend since, and this is that process's file.
    startRecorder.mockResolvedValue(
      memoryRecord({
        processStartedAt: "2026-01-02T14:05:00.000Z",
        lastSampleAt: "2026-01-02T14:30:00.000Z",
      }),
    );
    readNamespacedPod.mockResolvedValue(
      podWithLastState({
        reason: "OOMKilled",
        exitCode: 137,
        containerID: "containerd://abc",
        startedAt: "2026-01-01T10:00:00.000Z",
        finishedAt: "2026-01-02T14:00:00.000Z",
      }),
    );

    await reportAbnormalPreviousTermination();

    const [, options] = captureExceptionSentry.mock.calls[0];
    expect(options.tags).not.toHaveProperty("heap_limit_mib");
    expect(options.extra).not.toHaveProperty("memoryRecent");
    expect(options.tags).toMatchObject({ uptime: "24h_or_more" });
  });

  test("does not record memory outside Kubernetes", async () => {
    readFileMock.mockRejectedValue(
      Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
    );

    await reportAbnormalPreviousTermination();

    expect(startRecorder).not.toHaveBeenCalled();
  });

  test("reports an OOMKilled previous container as fatal and records a marker", async () => {
    primeFs(null);
    readNamespacedPod.mockResolvedValue(
      podWithLastState({
        reason: "OOMKilled",
        exitCode: 137,
        containerID: "containerd://abc",
      }),
    );

    await reportAbnormalPreviousTermination();

    expect(readNamespacedPod).toHaveBeenCalledWith({
      name: os.hostname(),
      namespace: "archestra",
    });

    expect(captureExceptionSentry).toHaveBeenCalledTimes(1);
    const [error, options] = captureExceptionSentry.mock.calls[0];
    expect(error.message).toContain("OOMKilled");
    expect(error.message).toContain("exit code 137");
    expect(options.level).toBe("fatal");
    expect(options.tags).toMatchObject({
      container: "archestra-platform",
      reason: "OOMKilled",
      exit_code: "137",
    });

    expect(options.fingerprint).toEqual([
      "container-abnormal-termination",
      "archestra-platform",
      "OOMKilled",
    ]);

    // Write-then-rename keeps the marker file crash-safe.
    expect(writeFileMock).toHaveBeenCalledWith(
      `${MARKER_PATH}.tmp`,
      JSON.stringify(["archestra-platform:containerd://abc"]),
    );
    expect(renameMock).toHaveBeenCalledWith(`${MARKER_PATH}.tmp`, MARKER_PATH);
  });

  test("logs, and does not report, a container that went down with its node", async () => {
    primeFs(null);
    // The node booted a minute ago; the previous container had run for days.
    vi.spyOn(os, "uptime").mockReturnValue(60);
    readNamespacedPod.mockResolvedValue(
      podWithLastState({
        reason: "Unknown",
        exitCode: 255,
        containerID: "containerd://node-lost",
        startedAt: new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString(),
      }),
    );

    await reportAbnormalPreviousTermination();

    expect(captureExceptionSentry).not.toHaveBeenCalled();
    expect(writeFileMock).toHaveBeenCalledWith(
      `${MARKER_PATH}.tmp`,
      JSON.stringify(["archestra-platform:containerd://node-lost"]),
    );
  });

  test("logs, and does not report, a container the runtime lost when its node rebooted", async () => {
    primeFs(null);
    // The node booted a minute ago; the pod had run on it for days.
    vi.spyOn(os, "uptime").mockReturnValue(60);
    readNamespacedPod.mockResolvedValue(
      podWithLastState(
        LOST_CONTAINER,
        new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString(),
      ),
    );

    await reportAbnormalPreviousTermination();

    expect(captureExceptionSentry).not.toHaveBeenCalled();
    expect(writeFileMock).toHaveBeenCalledTimes(1);
  });

  test("still reports a lost container when the node has been up since before the pod started", async () => {
    primeFs(null);
    vi.spyOn(os, "uptime").mockReturnValue(30 * 24 * 3600);
    readNamespacedPod.mockResolvedValue(
      podWithLastState(
        LOST_CONTAINER,
        new Date(Date.now() - 3600 * 1000).toISOString(),
      ),
    );

    await reportAbnormalPreviousTermination();

    expect(captureExceptionSentry).toHaveBeenCalledTimes(1);
  });

  test("still reports exit code 255 when the node has been up since before the container started", async () => {
    primeFs(null);
    vi.spyOn(os, "uptime").mockReturnValue(30 * 24 * 3600);
    readNamespacedPod.mockResolvedValue(
      podWithLastState({
        reason: "Unknown",
        exitCode: 255,
        containerID: "containerd://crashed",
        startedAt: new Date(Date.now() - 3600 * 1000).toISOString(),
      }),
    );

    await reportAbnormalPreviousTermination();

    expect(captureExceptionSentry).toHaveBeenCalledTimes(1);
  });

  test("still reports an OOM kill that happened before the node restarted", async () => {
    primeFs(null);
    vi.spyOn(os, "uptime").mockReturnValue(60);
    readNamespacedPod.mockResolvedValue(
      podWithLastState(
        {
          reason: "OOMKilled",
          exitCode: 137,
          containerID: "containerd://oom",
          startedAt: new Date(Date.now() - 3600 * 1000).toISOString(),
        },
        new Date(Date.now() - 7200 * 1000).toISOString(),
      ),
    );

    await reportAbnormalPreviousTermination();

    expect(captureExceptionSentry).toHaveBeenCalledTimes(1);
  });

  test("does not re-report a termination already recorded in the marker file", async () => {
    // the image's supervisor restarts the backend process without restarting the
    // container, so the same lastState is read again on the next boot.
    primeFs(["archestra-platform:containerd://abc"]);
    readNamespacedPod.mockResolvedValue(
      podWithLastState({
        reason: "OOMKilled",
        exitCode: 137,
        containerID: "containerd://abc",
      }),
    );

    await reportAbnormalPreviousTermination();

    expect(captureExceptionSentry).not.toHaveBeenCalled();
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  test("reports a new termination even when an older one is recorded", async () => {
    primeFs(["archestra-platform:containerd://old"]);
    readNamespacedPod.mockResolvedValue(
      podWithLastState({
        reason: "OOMKilled",
        exitCode: 137,
        containerID: "containerd://new",
      }),
    );

    await reportAbnormalPreviousTermination();

    expect(captureExceptionSentry).toHaveBeenCalledTimes(1);
    expect(writeFileMock).toHaveBeenCalledWith(
      `${MARKER_PATH}.tmp`,
      JSON.stringify([
        "archestra-platform:containerd://old",
        "archestra-platform:containerd://new",
      ]),
    );
  });

  test("reports a non-zero exit without OOM at error level", async () => {
    primeFs(null);
    readNamespacedPod.mockResolvedValue(
      podWithLastState({ reason: "Error", exitCode: 1 }),
    );

    await reportAbnormalPreviousTermination();

    expect(captureExceptionSentry).toHaveBeenCalledTimes(1);
    expect(captureExceptionSentry.mock.calls[0][1].level).toBe("error");
  });

  test("stays silent for a clean previous termination", async () => {
    primeFs(null);
    readNamespacedPod.mockResolvedValue(
      podWithLastState({ reason: "Completed", exitCode: 0 }),
    );

    await reportAbnormalPreviousTermination();

    expect(captureExceptionSentry).not.toHaveBeenCalled();
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  test("stays silent when the container never restarted", async () => {
    primeFs(null);
    readNamespacedPod.mockResolvedValue(podWithLastState(undefined));

    await reportAbnormalPreviousTermination();

    expect(captureExceptionSentry).not.toHaveBeenCalled();
  });

  test("does nothing outside Kubernetes (no service-account namespace file)", async () => {
    readFileMock.mockRejectedValue(
      Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
    );

    await reportAbnormalPreviousTermination();

    expect(loadFromCluster).not.toHaveBeenCalled();
    expect(readNamespacedPod).not.toHaveBeenCalled();
    expect(captureExceptionSentry).not.toHaveBeenCalled();
  });

  test("swallows Kubernetes API failures without throwing", async () => {
    primeFs(null);
    readNamespacedPod.mockRejectedValue(new Error("forbidden"));

    await expect(reportAbnormalPreviousTermination()).resolves.toBeUndefined();
    expect(captureExceptionSentry).not.toHaveBeenCalled();
  });
});
