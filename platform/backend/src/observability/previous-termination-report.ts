import { readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as k8s from "@kubernetes/client-node";
import * as Sentry from "@sentry/node";
import config from "@/config";
import logger from "@/logging";
import {
  describeMemorySample,
  type MemoryFlightRecord,
  type MemorySample,
  memoryFlightRecorder,
} from "./memory-flight-recorder";
import { productAnalytics } from "./product-analytics";

/**
 * Report this pod's previous container termination when it was abnormal.
 *
 * A memory-limit kill (OOMKilled, exit 137) takes the whole container down —
 * the process that could have reported the failure dies with it, so the kill
 * never reaches error tracking and shows up only as a silent RestartCount
 * bump (T-1015: /llm/logs OOM-killed staging pods for weeks unnoticed). On
 * boot, the replacement process reads its own pod's `lastState.terminated`
 * from the Kubernetes API and reports any abnormal termination to Sentry.
 *
 * Deliberate design points:
 * - The pod is resolved from the service-account namespace file plus an
 *   in-cluster client — never from the orchestrator's MCP-workload
 *   configuration, which may point at a different namespace or an external
 *   cluster.
 * - Each termination is reported once. The image's supervisor restarts the backend
 *   *process* without restarting the *container*, so the same lastState is
 *   re-read on every such restart; a marker file in container-local tmp
 *   (preserved across process restarts, wiped by a real container restart)
 *   suppresses the duplicates.
 *
 * - A container that went down with its node (the node rebooted after the
 *   container started) is logged, not reported: see `diedWithItsNode`.
 * - The report carries the memory history the previous process left behind
 *   (see `memoryFlightRecorder`), which this function also starts for the
 *   current process. Recording therefore runs exactly where a report can be
 *   made: in a Kubernetes pod, never in local development.
 * - Memory-limit kills are grouped by process type and by what filled the
 *   memory (see `oomKind`), so a heap leak in the web pods and native growth
 *   in the workers are separate issues, not one that never resolves.
 * - The report names the installation by its anonymous id, not a user: a
 *   container's death belongs to no request, and the id tells one
 *   installation that restarts all day from many that restarted once.
 *
 * Best-effort by design: outside Kubernetes the namespace file is absent and
 * this is a no-op; any failure is logged at debug level and never affects
 * startup.
 */
export async function reportAbnormalPreviousTermination(): Promise<void> {
  // Orchestrator off means no Kubernetes credentials at all, this read included.
  if (config.orchestrator.kubernetesEnabled === false) return;
  try {
    const namespace = (
      await readFile(SERVICE_ACCOUNT_NAMESPACE_PATH, "utf8")
    ).trim();

    // Before anything that can fail: the next process needs this one's
    // history whether or not this report succeeds.
    const previousMemory = await memoryFlightRecorder.start();

    const kubeConfig = new k8s.KubeConfig();
    kubeConfig.loadFromCluster();
    const coreApi = kubeConfig.makeApiClient(k8s.CoreV1Api);

    // The pod name is the container hostname in Kubernetes.
    const podName = os.hostname();
    const pod = await coreApi.readNamespacedPod({
      name: podName,
      namespace,
    });

    const alreadyReported = await readReportedMarkers();
    const instanceId = await productAnalytics.instanceIdOrNull();
    const newlyReported: string[] = [];

    for (const status of pod.status?.containerStatuses ?? []) {
      const terminated = status.lastState?.terminated;
      if (!terminated) {
        continue;
      }
      if (terminated.exitCode === 0 && terminated.reason !== "OOMKilled") {
        continue;
      }

      const marker = `${status.name}:${
        terminated.containerID ?? String(terminated.finishedAt ?? "unknown")
      }`;
      if (alreadyReported.includes(marker)) {
        continue;
      }
      newlyReported.push(marker);

      const reason = terminated.reason ?? "unknown";
      if (
        diedWithItsNode({ terminated, podStartedAt: pod.status?.startTime })
      ) {
        logger.warn(
          {
            podName,
            namespace,
            container: status.name,
            reason,
            exitCode: terminated.exitCode,
            startedAt: terminated.startedAt,
            podStartedAt: pod.status?.startTime,
          },
          "Previous container instance ended when its node restarted",
        );
        continue;
      }
      const error = new Error(
        `Container "${status.name}" in pod "${podName}" restarted after ${reason} (exit code ${terminated.exitCode})`,
      );
      error.name = "ContainerAbnormalTermination";

      const uptimeSeconds = secondsBetween(
        terminated.startedAt,
        terminated.finishedAt,
      );
      const memory = memoryBeforeExit({ record: previousMemory, terminated });
      const resources = pod.spec?.containers.find(
        (container) => container.name === status.name,
      )?.resources;
      const isOom = reason === "OOMKilled";

      const context = {
        podName,
        namespace,
        container: status.name,
        reason,
        exitCode: terminated.exitCode,
        restartCount: status.restartCount,
        startedAt: terminated.startedAt,
        finishedAt: terminated.finishedAt,
        uptimeSeconds,
        terminationMessage: terminated.message,
        memoryRequest: resources?.requests?.memory,
        memoryLimit: resources?.limits?.memory,
        qosClass: pod.status?.qosClass,
        ...memory?.extra,
      };

      logger.error(
        context,
        "Previous container instance terminated abnormally",
      );

      // Without a history there is nothing to tell the kinds apart by.
      const kind = isOom ? (memory?.oomKind ?? "unknown") : null;
      const fingerprint = [
        "container-abnormal-termination",
        status.name,
        reason,
        config.processType,
        ...(kind ? [kind] : []),
      ];

      Sentry.captureException(error, {
        level: isOom ? "fatal" : "error",
        fingerprint,
        ...(instanceId ? { user: { id: instanceId } } : {}),
        tags: {
          container: status.name,
          reason,
          exit_code: String(terminated.exitCode),
          process_type: config.processType,
          ...(kind ? { oom_kind: kind } : {}),
          ...(pod.status?.qosClass ? { qos_class: pod.status.qosClass } : {}),
          ...(uptimeSeconds !== null
            ? { uptime: uptimeBucket(uptimeSeconds) }
            : {}),
          ...memory?.tags,
        },
        extra: context,
      });
    }

    if (newlyReported.length > 0) {
      await writeReportedMarkers([...alreadyReported, ...newlyReported]);
    }
  } catch (error) {
    // Never let boot-time observability interfere with serving traffic.
    logger.debug(
      { err: error },
      "Skipped previous-termination report (not in a cluster, or pod status unavailable)",
    );
  }
}

// === Internal helpers

/**
 * True when the previous container went down with its node rather than on its
 * own: the node booted after that container had started, so nothing the
 * container did ended it. A node reboot, upgrade or preemption is the
 * operator's event, not an application failure, so it is logged and not
 * reported as an error.
 *
 * Kubernetes records such a container in one of two ways. When the container
 * runtime still knows the container after the boot, it never saw it exit and
 * reports exit code 255 with the container's start time. When the runtime no
 * longer knows it, the kubelet fills in `ContainerStatusUnknown` with a
 * placeholder exit code of 137 and no times. The pod's start time, which a node
 * reboot does not change, stands in for the container's there.
 *
 * A container shares its node's kernel, so `os.uptime()` here is the node's.
 */
function diedWithItsNode(params: {
  terminated: k8s.V1ContainerStateTerminated;
  podStartedAt: Date | undefined;
}): boolean {
  const { terminated, podStartedAt } = params;
  let startedAt: Date | undefined;
  if (terminated.reason === CONTAINER_LOST_REASON) startedAt = podStartedAt;
  else if (terminated.exitCode === NODE_LOST_EXIT_CODE)
    startedAt = terminated.startedAt;
  if (!startedAt) return false;
  const nodeBootedAt = Date.now() - os.uptime() * 1000;
  return nodeBootedAt > new Date(startedAt).getTime();
}

/**
 * What the previous process recorded about its memory, when that record
 * belongs to this termination: the process started and took its last sample
 * while the terminated container was running. A record from any other time
 * (an older container, or a process the supervisor restarted since) says
 * nothing about this exit and is left out.
 *
 * The record is the backend process's. A pod's other containers are reported
 * by this function too, and one that ended in the same window gets the same
 * history, which is still what the backend was doing at that moment.
 */
function memoryBeforeExit(params: {
  record: MemoryFlightRecord | null;
  terminated: k8s.V1ContainerStateTerminated;
}): {
  tags: Record<string, string>;
  extra: Record<string, unknown>;
  oomKind: string;
} | null {
  const { record, terminated } = params;
  const lastSample = record?.recent.at(-1);
  if (!record || !lastSample) return null;
  if (!terminated.startedAt || !terminated.finishedAt) return null;

  const containerStarted = new Date(terminated.startedAt).getTime();
  const containerFinished = new Date(terminated.finishedAt).getTime();
  const processStarted = Date.parse(record.processStartedAt);
  const lastSampled = Date.parse(lastSample.at);
  if (
    !(processStarted >= containerStarted - CLOCK_SLACK_MS) ||
    !(lastSampled <= containerFinished + CLOCK_SLACK_MS)
  ) {
    return null;
  }

  return {
    oomKind: oomKind({ record, lastSample }),
    tags: {
      heap_limit_mib: String(record.heapLimitMib),
      heap_profile: record.heapProfile ? "yes" : "no",
      ...(record.containerLimitMib !== null
        ? { memory_limit_mib: String(record.containerLimitMib) }
        : {}),
    },
    extra: {
      heapLimitMib: record.heapLimitMib,
      containerLimitMib: record.containerLimitMib,
      // A long gap means the process had stopped running its timers, as it
      // does while the kernel reclaims memory for it.
      secondsFromLastSampleToExit: Math.max(
        0,
        Math.round((containerFinished - lastSampled) / 1000),
      ),
      containerPeakMib: record.containerPeakMib,
      // More kills than this one means the kernel had already killed another
      // process of the container, such as a child, without ending it.
      containerOomKills: record.containerOomKills,
      containerLimitHits: record.containerLimitHits,
      workload: record.workload,
      ...(record.heapProfile
        ? {
            heapProfileAt: record.heapProfile.at,
            heapProfileUsedPercent: record.heapProfile.usedPercent,
            heapProfile: record.heapProfile.lines,
          }
        : {}),
      memoryRecent: record.recent.map(describeMemorySample),
      memoryTrend: record.trend.map(describeMemorySample),
    },
  };
}

/**
 * A first reading of what filled the container's memory, from the last
 * sample before the exit. It sorts reports into issues and says where to look
 * first; the samples themselves are the evidence.
 *
 * - `js_heap`: the JavaScript heap was at its own limit.
 * - `other_process`: the container held far more allocated memory than this
 *   process did, so something else in it grew.
 * - `shared_memory`: memory-backed files (a tmpfs, shared memory), which count
 *   against the limit and are never reclaimed.
 * - `buffers`: memory outside the heap, mostly Buffers and ArrayBuffers, as
 *   request and response bodies are.
 * - `native`: memory outside the heap that JavaScript does not account for,
 *   as native add-ons and the allocator hold.
 * - `page_cache`: file cache, which the kernel normally gives back.
 * - `unknown`: none of these stood out, or the container's figures could not
 *   be read. The kill can also have come faster than a sample.
 */
function oomKind(params: {
  record: MemoryFlightRecord;
  lastSample: MemorySample;
}): string {
  const { record, lastSample: sample } = params;
  if (sample.heapUsedMib >= HEAP_FULL_SHARE * record.heapLimitMib) {
    return "js_heap";
  }
  const limit = record.containerLimitMib;
  if (limit === null) return "unknown";

  const large = LARGE_SHARE_OF_LIMIT * limit;
  if (
    sample.containerAnonMib !== null &&
    sample.containerAnonMib - sample.rssMib >= large
  ) {
    return "other_process";
  }
  if (sample.containerShmemMib !== null && sample.containerShmemMib >= large) {
    return "shared_memory";
  }
  const outsideHeap = sample.rssMib - sample.heapTotalMib;
  if (outsideHeap >= large) {
    // `external` already includes ArrayBuffers.
    return sample.externalMib >= outsideHeap / 2 ? "buffers" : "native";
  }
  if (
    sample.containerFileMib !== null &&
    sample.containerFileMib - (sample.containerShmemMib ?? 0) >= large
  ) {
    return "page_cache";
  }
  return "unknown";
}

/** The heap counts as full from this share of its limit. */
const HEAP_FULL_SHARE = 0.85;

/**
 * A share of the container's limit that no part but the heap should hold: the
 * launcher leaves 40% of the limit for everything outside the heap.
 */
const LARGE_SHARE_OF_LIMIT = 0.3;

function secondsBetween(
  start: Date | undefined,
  end: Date | undefined,
): number | null {
  if (!start || !end) return null;
  const seconds = Math.round(
    (new Date(end).getTime() - new Date(start).getTime()) / 1000,
  );
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

/**
 * How long the container ran, as a tag to filter on: minutes point to a
 * request or a startup task, a day or more to a slow leak.
 */
function uptimeBucket(seconds: number): string {
  if (seconds < 10 * 60) return "under_10m";
  if (seconds < 60 * 60) return "under_1h";
  if (seconds < 6 * 60 * 60) return "under_6h";
  if (seconds < 24 * 60 * 60) return "under_24h";
  return "24h_or_more";
}

/** Kubernetes records container times to the second. */
const CLOCK_SLACK_MS = 5_000;

/** What the container runtime records for a container it never saw exit. */
const NODE_LOST_EXIT_CODE = 255;

/** What the kubelet records for a container the runtime no longer knows. */
const CONTAINER_LOST_REASON = "ContainerStatusUnknown";

/** Present exactly when this process runs inside a Kubernetes pod. */
const SERVICE_ACCOUNT_NAMESPACE_PATH =
  "/var/run/secrets/kubernetes.io/serviceaccount/namespace";

/**
 * Container-local record of terminations already reported by this container
 * instance — preserved across supervisor-level process restarts, wiped by a
 * real container restart.
 */
const REPORTED_MARKER_PATH = path.join(
  os.tmpdir(),
  "archestra-terminations-reported.json",
);

async function readReportedMarkers(): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(REPORTED_MARKER_PATH, "utf8"),
    );
    return Array.isArray(parsed)
      ? parsed.filter((m): m is string => typeof m === "string")
      : [];
  } catch {
    return [];
  }
}

async function writeReportedMarkers(markers: string[]): Promise<void> {
  try {
    // Write-then-rename: an interrupted in-place write would leave corrupt
    // JSON, which reads back as "no markers" and re-reports stale kills.
    const tmpPath = `${REPORTED_MARKER_PATH}.tmp`;
    await writeFile(tmpPath, JSON.stringify(markers));
    await rename(tmpPath, REPORTED_MARKER_PATH);
  } catch (error) {
    logger.debug({ err: error }, "Could not persist termination-report marker");
  }
}
