import type { HeapProfiler } from "node:inspector";
import { Session } from "node:inspector/promises";
import path from "node:path";
import logger from "@/logging";

/**
 * Finds the code that allocated the memory a process is holding, once the
 * process is running out of it.
 *
 * V8's sampling heap profiler records the call stack of about one allocation
 * in every `SAMPLING_INTERVAL_BYTES` and forgets those that are freed, so a
 * profile lists where the memory still alive came from. It runs only while
 * memory use is high: a healthy process pays nothing, and a process that is
 * filling up is profiled from 70% of its limit. Allocations made before that
 * are not in the profile. What keeps growing is, and that is the leak.
 *
 * A profile is taken at 85% and at every further 5%, since nothing can be
 * taken at the kill itself. It covers the JavaScript heap only: memory held
 * outside it (Buffers, native add-ons) shows as the small objects that own it.
 *
 * A profile holds function names, bundle positions and sizes: no values.
 */
class HeapSamplingProfiler {
  private session: Session | null = null;
  private lastProfiledShare: number | null = null;
  private unavailable = false;

  /**
   * Take the share of its memory limit the process is using (0 to 1), start
   * or stop sampling as that crosses the thresholds, and return a profile
   * when one is due.
   */
  async observe(usedShare: number): Promise<HeapProfile | null> {
    if (this.unavailable) return null;
    try {
      if (!this.session) {
        if (usedShare < START_SHARE) return null;
        const session = new Session();
        session.connect();
        await session.post("HeapProfiler.enable");
        await session.post("HeapProfiler.startSampling", {
          samplingInterval: SAMPLING_INTERVAL_BYTES,
        });
        this.session = session;
        return null;
      }
      if (usedShare < STOP_SHARE) {
        await this.stop();
        return null;
      }
      if (
        usedShare < FIRST_PROFILE_SHARE ||
        (this.lastProfiledShare !== null &&
          usedShare < this.lastProfiledShare + PROFILE_STEP_SHARE)
      ) {
        return null;
      }
      const { profile } = await this.session.post(
        "HeapProfiler.getSamplingProfile",
      );
      this.lastProfiledShare = usedShare;
      return {
        at: new Date().toISOString(),
        usedPercent: Math.round(usedShare * 100),
        lines: describeHeapProfile(profile),
      };
    } catch (error) {
      // A runtime without the inspector: never try again.
      this.unavailable = true;
      logger.debug({ err: error }, "Heap sampling is unavailable");
      return null;
    }
  }

  async stop(): Promise<void> {
    const session = this.session;
    this.session = null;
    this.lastProfiledShare = null;
    if (!session) return;
    try {
      await session.post("HeapProfiler.stopSampling");
    } catch {
      // Already stopped.
    }
    session.disconnect();
  }

  /** @public — exported for testability */
  reset(): void {
    this.session = null;
    this.lastProfiledShare = null;
    this.unavailable = false;
  }
}

export const heapSamplingProfiler = new HeapSamplingProfiler();

export type HeapProfile = {
  at: string;
  /** The share of its limit the process used when the profile was taken. */
  usedPercent: number;
  lines: string[];
};

/**
 * The call stacks holding the most memory, largest first, one per line with
 * the allocating function first: `12.4MiB parse (server.mjs:1200) < handle
 * (server.mjs:88)`. The first line is the total the profile accounts for,
 * which is an estimate from samples.
 * @public — exported for testability
 */
export function describeHeapProfile(
  profile: HeapProfiler.SamplingHeapProfile,
): string[] {
  const stacks: { bytes: number; frames: string[] }[] = [];
  let totalBytes = 0;

  const visit = (
    node: HeapProfiler.SamplingHeapProfileNode,
    callers: string[],
  ): void => {
    const frame = describeFrame(node.callFrame);
    const frames = frame ? [frame, ...callers] : callers;
    if (node.selfSize > 0) {
      totalBytes += node.selfSize;
      stacks.push({
        bytes: node.selfSize,
        frames: frames.slice(0, MAX_FRAMES),
      });
    }
    for (const child of node.children) visit(child, frames);
  };
  visit(profile.head, []);

  stacks.sort((a, b) => b.bytes - a.bytes);
  return [
    `sampled live heap: ${toMib(totalBytes)}MiB in ${stacks.length} call stacks`,
    ...stacks
      .slice(0, MAX_STACKS)
      .map(
        (stack) =>
          `${toMib(stack.bytes)}MiB ${stack.frames.join(" < ") || "(no JavaScript frame)"}`,
      ),
  ];
}

// === Internal helpers

/** Sampling starts here and stops again well below, so it does not flap. */
const START_SHARE = 0.7;
const STOP_SHARE = 0.5;
const FIRST_PROFILE_SHARE = 0.85;
const PROFILE_STEP_SHARE = 0.05;

/** Node's own default for `--heap-prof-interval`. */
const SAMPLING_INTERVAL_BYTES = 512 * 1024;

const MAX_STACKS = 30;
const MAX_FRAMES = 6;

function describeFrame(frame: {
  functionName: string;
  url: string;
  lineNumber: number;
}): string | null {
  if (frame.functionName === "(root)") return null;
  const name = frame.functionName || "(anonymous)";
  if (!frame.url) return name;
  // The file's name only: the path says where the deployment is installed.
  return `${name} (${path.basename(frame.url)}:${frame.lineNumber + 1})`;
}

function toMib(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}
