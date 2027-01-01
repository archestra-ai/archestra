import { readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type IntervalHistogram,
  monitorEventLoopDelay,
  PerformanceObserver,
} from "node:perf_hooks";
import v8 from "node:v8";
import { z } from "zod";
import logger from "@/logging";
import { heapSamplingProfiler } from "./heap-sampling-profiler";

/**
 * Keeps a short history of this process's memory use in a file, so the process
 * that starts after a memory-limit kill can say what the killed one was doing.
 *
 * A memory-limit kill gives the process no chance to report anything: the
 * only record of it is what was already on disk. The file lives in the
 * temporary directory, which the Helm chart mounts as a pod volume, so it
 * outlives the container and is read by the next one (see
 * `reportAbnormalPreviousTermination`). Where the temporary directory belongs
 * to the container instead, the file is lost with it and the report simply
 * carries no memory history.
 *
 * Two histories are kept: the last few minutes in detail, which show a spike,
 * and one sample every half hour for a day, which shows a slow leak. Beside
 * them is what the process was doing at the last sample, as the other parts
 * of the backend describe it (see `registerWorkloadSource`).
 *
 * When memory use is high, the record also gets a heap profile: the code
 * that allocated what the process still holds (see `heapSamplingProfiler`).
 *
 * Only sizes, counts, route patterns and function names are recorded: no
 * request, user or configuration content.
 */
class MemoryFlightRecorder {
  private timer: NodeJS.Timeout | null = null;
  private record: MemoryFlightRecord | null = null;
  private readonly workloadSources = new Map<string, () => string[]>();
  private loopDelay: IntervalHistogram | null = null;
  private gcObserver: PerformanceObserver | null = null;
  private gcMs = 0;
  private gcCount = 0;

  /**
   * Have a part of the backend describe its current work in each sample: a
   * few short lines of counts and names, such as requests in flight by route.
   * Registering a name again replaces it. The lines reach error reports, so
   * they must hold no request, user or configuration content.
   */
  registerWorkloadSource(name: string, describe: () => string[]): void {
    this.workloadSources.set(name, describe);
  }

  /**
   * Start recording, and return what the previous process recorded (null when
   * it left nothing readable). Later calls return null and change nothing.
   */
  async start(): Promise<MemoryFlightRecord | null> {
    if (this.timer) return null;
    // Claimed before the first await, so a concurrent call cannot start twice.
    this.timer = setInterval(() => void this.sample(), RECENT_INTERVAL_MS);
    // Never keeps the process alive on its own.
    this.timer.unref();

    this.loopDelay = monitorEventLoopDelay({ resolution: 20 });
    this.loopDelay.enable();
    this.gcObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        this.gcMs += entry.duration;
        this.gcCount += 1;
      }
    });
    this.gcObserver.observe({ entryTypes: ["gc"] });

    const previous = await readRecord();
    this.record = {
      processStartedAt: new Date().toISOString(),
      heapLimitMib: toMib(v8.getHeapStatistics().heap_size_limit),
      containerLimitMib: null,
      containerPeakMib: null,
      containerOomKills: null,
      containerLimitHits: null,
      workload: [],
      heapProfile: null,
      recent: [],
      trend: [],
    };
    await this.sample();
    return previous;
  }

  /** @public — exported for testability */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.record = null;
    this.loopDelay?.disable();
    this.loopDelay = null;
    this.gcObserver?.disconnect();
    this.gcObserver = null;
    this.gcMs = 0;
    this.gcCount = 0;
    void heapSamplingProfiler.stop();
  }

  private describeWorkload(): string[] {
    const lines: string[] = [];
    for (const [name, describe] of this.workloadSources) {
      try {
        lines.push(...describe());
      } catch (error) {
        logger.debug({ err: error, name }, "Could not describe workload");
      }
    }
    return lines.slice(0, MAX_WORKLOAD_LINES);
  }

  /** Since the previous sample; reading starts the next interval. */
  private takeLoopDelayP99Ms(): number {
    const histogram = this.loopDelay;
    if (!histogram) return 0;
    const p99 = histogram.percentile(99) / 1e6;
    histogram.reset();
    return Number.isFinite(p99) ? Math.round(p99) : 0;
  }

  private async sample(): Promise<void> {
    const record = this.record;
    if (!record) return;
    try {
      const at = new Date().toISOString();
      const usage = process.memoryUsage();
      const container = await readContainerMemory();
      const sample: MemorySample = {
        at,
        rssMib: toMib(usage.rss),
        heapUsedMib: toMib(usage.heapUsed),
        heapTotalMib: toMib(usage.heapTotal),
        externalMib: toMib(usage.external),
        arrayBuffersMib: toMib(usage.arrayBuffers),
        containerUsedMib: container.usedMib,
        containerAnonMib: container.anonMib,
        containerFileMib: container.fileMib,
        containerShmemMib: container.shmemMib,
        containerKernelMib: container.kernelMib,
        loopDelayP99Ms: this.takeLoopDelayP99Ms(),
        gcMs: Math.round(this.gcMs),
        gcCount: this.gcCount,
      };
      this.gcMs = 0;
      this.gcCount = 0;
      record.containerLimitMib = container.limitMib;
      record.containerPeakMib = container.peakMib;
      record.containerOomKills = container.oomKills;
      record.containerLimitHits = container.limitHits;
      record.workload = this.describeWorkload();
      const heapProfile = await heapSamplingProfiler.observe(
        usedShare({ sample, record }),
      );
      // An earlier profile stays until a later one replaces it.
      if (heapProfile) record.heapProfile = heapProfile;

      record.recent.push(sample);
      if (record.recent.length > RECENT_MAX_SAMPLES) record.recent.shift();

      const lastTrend = record.trend.at(-1);
      if (
        !lastTrend ||
        Date.parse(sample.at) - Date.parse(lastTrend.at) >= TREND_INTERVAL_MS
      ) {
        record.trend.push(sample);
        if (record.trend.length > TREND_MAX_SAMPLES) record.trend.shift();
      }

      // Write-then-rename: a kill in the middle of an in-place write would
      // leave a file that cannot be read, at the moment it is needed.
      const tmpPath = `${RECORD_PATH}.tmp`;
      await writeFile(tmpPath, JSON.stringify(record));
      await rename(tmpPath, RECORD_PATH);
    } catch (error) {
      logger.debug({ err: error }, "Could not record a memory sample");
    }
  }
}

export const memoryFlightRecorder = new MemoryFlightRecorder();

/**
 * One sample as a single line, in MiB: error reports cut nested objects off
 * at a shallow depth, and a line per sample reads as a table.
 */
export function describeMemorySample(sample: MemorySample): string {
  const parts = [
    sample.at,
    `rss=${sample.rssMib}`,
    `heap=${sample.heapUsedMib}/${sample.heapTotalMib}`,
    `external=${sample.externalMib}`,
    `arrayBuffers=${sample.arrayBuffersMib}`,
  ];
  if (sample.containerUsedMib !== null) {
    parts.push(`container=${sample.containerUsedMib}`);
  }
  if (sample.containerAnonMib !== null) {
    parts.push(`anon=${sample.containerAnonMib}`);
  }
  if (sample.containerFileMib !== null) {
    parts.push(`file=${sample.containerFileMib}`);
  }
  if (sample.containerShmemMib !== null) {
    parts.push(`shmem=${sample.containerShmemMib}`);
  }
  if (sample.containerKernelMib !== null) {
    parts.push(`kernel=${sample.containerKernelMib}`);
  }
  parts.push(
    `loopDelayP99=${sample.loopDelayP99Ms}ms`,
    `gc=${sample.gcMs}ms/${sample.gcCount}`,
  );
  return parts.join(" ");
}

// === Internal helpers

const MemorySampleSchema = z.object({
  at: z.string(),
  rssMib: z.number(),
  heapUsedMib: z.number(),
  heapTotalMib: z.number(),
  externalMib: z.number(),
  arrayBuffersMib: z.number(),
  containerUsedMib: z.number().nullable(),
  containerAnonMib: z.number().nullable(),
  containerFileMib: z.number().nullable(),
  /** Memory-backed files (tmpfs, shared memory): counted, never reclaimed. */
  containerShmemMib: z.number().nullable(),
  containerKernelMib: z.number().nullable(),
  /** Event-loop delay and garbage collection since the previous sample. */
  loopDelayP99Ms: z.number(),
  gcMs: z.number(),
  gcCount: z.number(),
});

const MemoryFlightRecordSchema = z.object({
  processStartedAt: z.string(),
  heapLimitMib: z.number(),
  containerLimitMib: z.number().nullable(),
  /** The container's highest usage, which can fall between two samples. */
  containerPeakMib: z.number().nullable(),
  /** Processes the kernel killed in this container for its memory limit. */
  containerOomKills: z.number().nullable(),
  /** Times the container's usage reached its limit. */
  containerLimitHits: z.number().nullable(),
  /** What the process was doing at the last sample. */
  workload: z.array(z.string()),
  /** The latest heap profile, taken while memory use was high. */
  heapProfile: z
    .object({
      at: z.string(),
      usedPercent: z.number(),
      lines: z.array(z.string()),
    })
    .nullable(),
  recent: z.array(MemorySampleSchema),
  trend: z.array(MemorySampleSchema),
});

export type MemorySample = z.infer<typeof MemorySampleSchema>;
export type MemoryFlightRecord = z.infer<typeof MemoryFlightRecordSchema>;

const RECORD_PATH = path.join(os.tmpdir(), "archestra-memory-samples.json");

const RECENT_INTERVAL_MS = 15_000;
/** Five minutes of detail. */
const RECENT_MAX_SAMPLES = 20;
const TREND_INTERVAL_MS = 30 * 60_000;
/** A day of half-hourly samples. */
const TREND_MAX_SAMPLES = 48;
/** Keeps a misbehaving source from filling the report. */
const MAX_WORKLOAD_LINES = 40;

/**
 * A control group without a memory limit reports "max" (v2) or a number near
 * the largest 64-bit integer (v1). Anything this large is no limit.
 */
const NO_LIMIT_BYTES = 2 ** 60;

/**
 * How close the process is to being killed, as a share of a limit (0 to 1):
 * the larger of the heap against its own limit, which ends the process with
 * a fatal error, and the container's memory against its limit, which gets it
 * killed. Page cache is left out of the container's figure, since the kernel
 * gives it back before it kills anything; memory-backed files are kept in.
 */
function usedShare(params: {
  sample: MemorySample;
  record: MemoryFlightRecord;
}): number {
  const { sample, record } = params;
  const heapShare =
    record.heapLimitMib > 0 ? sample.heapUsedMib / record.heapLimitMib : 0;
  if (record.containerLimitMib === null || sample.containerUsedMib === null) {
    return heapShare;
  }
  const reclaimable = Math.max(
    0,
    (sample.containerFileMib ?? 0) - (sample.containerShmemMib ?? 0),
  );
  return Math.max(
    heapShare,
    (sample.containerUsedMib - reclaimable) / record.containerLimitMib,
  );
}

async function readRecord(): Promise<MemoryFlightRecord | null> {
  try {
    const parsed = MemoryFlightRecordSchema.safeParse(
      JSON.parse(await readFile(RECORD_PATH, "utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * The container's memory as the kernel counts it against the limit, from
 * control group v2 or v1. `anon` is memory the processes allocated, `file` is
 * page cache, which the kernel gives back under pressure, except its `shmem`
 * part. Every field is null where it cannot be read, as on a machine without
 * control groups.
 */
async function readContainerMemory(): Promise<ContainerMemory> {
  const [usedV2, limitV2, peakV2, statV2, eventsV2] = await Promise.all([
    readNumber("/sys/fs/cgroup/memory.current"),
    readNumber("/sys/fs/cgroup/memory.max"),
    readNumber("/sys/fs/cgroup/memory.peak"),
    readStat("/sys/fs/cgroup/memory.stat"),
    readStat("/sys/fs/cgroup/memory.events"),
  ]);
  if (usedV2 !== null) {
    return {
      usedMib: toMib(usedV2),
      limitMib: limitMib(limitV2),
      peakMib: mibOrNull(peakV2),
      anonMib: mibOrNull(statV2.anon),
      fileMib: mibOrNull(statV2.file),
      shmemMib: mibOrNull(statV2.shmem),
      kernelMib: mibOrNull(statV2.kernel),
      oomKills: eventsV2.oom_kill ?? null,
      limitHits: eventsV2.max ?? null,
    };
  }
  const [usedV1, limitV1, peakV1, statV1, limitHitsV1] = await Promise.all([
    readNumber("/sys/fs/cgroup/memory/memory.usage_in_bytes"),
    readNumber("/sys/fs/cgroup/memory/memory.limit_in_bytes"),
    readNumber("/sys/fs/cgroup/memory/memory.max_usage_in_bytes"),
    readStat("/sys/fs/cgroup/memory/memory.stat"),
    readNumber("/sys/fs/cgroup/memory/memory.failcnt"),
  ]);
  return {
    usedMib: mibOrNull(usedV1),
    limitMib: limitMib(limitV1),
    peakMib: mibOrNull(peakV1),
    anonMib: mibOrNull(statV1.rss),
    fileMib: mibOrNull(statV1.cache),
    shmemMib: mibOrNull(statV1.shmem),
    kernelMib: null,
    oomKills: null,
    limitHits: limitHitsV1,
  };
}

type ContainerMemory = {
  usedMib: number | null;
  limitMib: number | null;
  peakMib: number | null;
  anonMib: number | null;
  fileMib: number | null;
  shmemMib: number | null;
  kernelMib: number | null;
  oomKills: number | null;
  limitHits: number | null;
};

async function readNumber(file: string): Promise<number | null> {
  try {
    const value = Number((await readFile(file, "utf8")).trim());
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/** A `memory.stat` or `memory.events` file: one "name value" pair per line. */
async function readStat(file: string): Promise<Record<string, number>> {
  const stat: Record<string, number> = {};
  try {
    for (const line of (await readFile(file, "utf8")).split("\n")) {
      const [name, value] = line.split(" ");
      const parsed = Number(value);
      if (name && Number.isFinite(parsed)) stat[name] = parsed;
    }
  } catch {
    // No such file: nothing to report.
  }
  return stat;
}

function limitMib(bytes: number | null): number | null {
  return bytes === null || bytes >= NO_LIMIT_BYTES ? null : toMib(bytes);
}

function mibOrNull(bytes: number | null | undefined): number | null {
  return bytes === null || bytes === undefined ? null : toMib(bytes);
}

function toMib(bytes: number): number {
  return Math.round(bytes / (1024 * 1024));
}
