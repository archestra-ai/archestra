import logger from "@/logging";
import { TaskModel } from "@/models";
import type { TaskHandlerContext } from "@/types";

/** Finished rows stay this long, for debugging recent failures. */
const RETENTION_DAYS = 7;
const BATCH_SIZE = 5_000;
// Bounds one run; an hourly tick drains a large backlog over a few runs.
const MAX_BATCHES = 100;

export async function handleTaskHistoryCleanup(
  _payload?: Record<string, unknown>,
  context?: TaskHandlerContext,
): Promise<void> {
  const before = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const keepIds = await TaskModel.findLatestFinishedIds();

  let deleted = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    if (context?.shutdownSignal?.aborted) break;
    const removed = await TaskModel.deleteFinishedBefore({
      before,
      keepIds,
      batchSize: BATCH_SIZE,
    });
    deleted += removed;
    if (removed < BATCH_SIZE) break;
  }

  logger[deleted > 0 ? "info" : "debug"](
    { deleted, retentionDays: RETENTION_DAYS },
    "task history cleanup: complete",
  );
}
