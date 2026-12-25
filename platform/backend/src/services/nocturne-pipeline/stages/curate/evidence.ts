import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type * as Wire from "@archestra/nocturne-rs/wire";
import type { RunContext } from "../../run/context";
import type { CuratorStage } from "../../run/state";

/** Days of evidence the curator weighs, up to the run's day: the core's default window. */
const WINDOW_DAYS = 90;

/** The first day of the run's window, `YYYY-MM-DD`. */
export function windowStart(run: Pick<RunContext, "now">): string {
  const since = new Date(`${run.now}T00:00:00Z`);
  since.setUTCDate(since.getUTCDate() - WINDOW_DAYS);
  return since.toISOString().slice(0, 10);
}

/** What the core reads of the run: never the turns and receipts beside it. */
export function runFacts(state: CuratorStage): Wire.RunFacts {
  const { evidence, refs, entries, insights } = state;
  return { evidence, refs, entries, insights };
}

/**
 * The scope's evidence files in a fresh directory, by its real path (the
 * agent canonicalizes it). The caller removes it.
 */
export async function writeEvidence(
  files: Wire.EvidenceFile[],
): Promise<string> {
  const dir = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "nocturne-evidence-")),
  );
  try {
    for (const file of files) {
      const target = path.join(dir, file.path);
      // The core names files safely; a path that leaves the dir is a bug.
      if (!target.startsWith(`${dir}${path.sep}`)) {
        throw new Error(`An evidence file leaves its directory: ${file.path}`);
      }
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.text, { flag: "wx" });
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return dir;
}
