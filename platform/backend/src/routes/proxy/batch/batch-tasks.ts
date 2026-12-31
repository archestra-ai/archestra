import { z } from "zod";
import { TaskModel } from "@/models";
import ProxyProviderBatchModel from "@/models/proxy-provider-batch";
import { taskQueueService } from "@/task-queue";
import { settleBatch } from "./batch-settlement";

/** Batches whose settlement one sweep starts. Later sweeps take the rest. */
const SWEEP_LIMIT = 100;
/**
 * A settlement step stops after this long and resumes on the next sweep, so a
 * large batch never holds a worker past the queue's stuck-task timeout.
 */
const STEP_BUDGET_MS = 3 * 60 * 1000;

/**
 * Register the tasks that record the usage of provider batches. They run
 * whether or not batch routes are enabled, so batches created before the
 * routes were switched off are still settled.
 */
export function registerLlmBatchTaskHandlers(
  queue: typeof taskQueueService,
): void {
  queue.registerHandler(
    "check_due_llm_batch_settlements",
    enqueueDueBatchSettlements,
  );
  queue.registerHandler("llm_batch_settlement", async (payload) => {
    const { batchId } = z.object({ batchId: z.uuid() }).parse(payload);
    await settleBatch(batchId, Date.now() + STEP_BUDGET_MS);
  });
}

/**
 * Start a settlement step for every batch that is due one. A batch with a
 * step already queued or running is left alone, so a slow step is never
 * doubled, and a batch whose task died is offered again by a later sweep.
 */
async function enqueueDueBatchSettlements(): Promise<void> {
  const due = await ProxyProviderBatchModel.findDue(SWEEP_LIMIT);
  if (!due.length) return;
  const active = await TaskModel.findActivePayloadValues(
    "llm_batch_settlement",
    "batchId",
  );
  for (const batch of due) {
    if (active.has(batch.id)) continue;
    await taskQueueService.enqueue({
      taskType: "llm_batch_settlement",
      payload: { batchId: batch.id },
      // The batch row counts failed steps itself and is offered again by the
      // next sweep, so the queue's own retries would only double them.
      maxAttempts: 1,
    });
  }
}
