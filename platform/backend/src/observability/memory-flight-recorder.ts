import { readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import { z } from "zod";
import logger from "@/logging";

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
 * and one sample every half hour for a day, which shows a slow leak.
 *
 * Only sizes are recorded: no request, user or configuration content.
 */
class MemoryFlightRecorder {
  private timer: NodeJS.Timeout | null = null;
  private record: MemoryFlightRecord | null = null;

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

    const previous = await readRecord();
    this.record = {
      processStartedAt: new Date().toISOString(),
      heapLimitMib: toMib(v8.getHeapStatistics().heap_size_limit),
      containerLimitMib: null,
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
      };
      record.containerLimitMib = container.limitMib;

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
});

const MemoryFlightRecordSchema = z.object({
  processStartedAt: z.string(),
  heapLimitMib: z.number(),
  containerLimitMib: z.number().nullable(),
  recent: z.array(MemorySampleSchema),
  trend: z.array(MemorySampleSchema),
});

type MemorySample = z.infer<typeof MemorySampleSchema>;
export type MemoryFlightRecord = z.infer<typeof MemoryFlightRecordSchema>;

const RECORD_PATH = path.join(os.tmpdir(), "archestra-memory-samples.json");

const RECENT_INTERVAL_MS = 15_000;
/** Five minutes of detail. */
const RECENT_MAX_SAMPLES = 20;
const TREND_INTERVAL_MS = 30 * 60_000;
/** A day of half-hourly samples. */
const TREND_MAX_SAMPLES = 48;

/**
 * A control group without a memory limit reports "max" (v2) or a number near
 * the largest 64-bit integer (v1). Anything this large is no limit.
 */
const NO_LIMIT_BYTES = 2 ** 60;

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
 * page cache, which the kernel gives back under pressure. Every field is null
 * where it cannot be read, as on a machine without control groups.
 */
async function readContainerMemory(): Promise<{
  usedMib: number | null;
  limitMib: number | null;
  anonMib: number | null;
  fileMib: number | null;
}> {
  const [usedV2, limitV2, statV2] = await Promise.all([
    readNumber("/sys/fs/cgroup/memory.current"),
    readNumber("/sys/fs/cgroup/memory.max"),
    readStat("/sys/fs/cgroup/memory.stat"),
  ]);
  if (usedV2 !== null) {
    return {
      usedMib: toMib(usedV2),
      limitMib: limitMib(limitV2),
      anonMib: mibOrNull(statV2.anon),
      fileMib: mibOrNull(statV2.file),
    };
  }
  const [usedV1, limitV1, statV1] = await Promise.all([
    readNumber("/sys/fs/cgroup/memory/memory.usage_in_bytes"),
    readNumber("/sys/fs/cgroup/memory/memory.limit_in_bytes"),
    readStat("/sys/fs/cgroup/memory/memory.stat"),
  ]);
  return {
    usedMib: mibOrNull(usedV1),
    limitMib: limitMib(limitV1),
    anonMib: mibOrNull(statV1.rss),
    fileMib: mibOrNull(statV1.cache),
  };
}

async function readNumber(file: string): Promise<number | null> {
  try {
    const value = Number((await readFile(file, "utf8")).trim());
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/** A `memory.stat` file: one "name value" pair per line. */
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
