import logger from "@/logging";
import { UserModel } from "@/models";
import type { TaskHandlerContext } from "@/types";

/** A deferred deletion gets this long before the sweep takes it over. */
const PENDING_GRACE_MS = 15 * 60 * 1000;
/** Bounds one sweep; the next one continues. */
const SWEEP_LIMIT = 50;

/** Deletes one user whose account a member removal closed for deletion. */
export async function handleUserDeletion(
  payload: Record<string, unknown>,
): Promise<void> {
  const { userId } = payload;
  if (typeof userId !== "string") throw new Error("Missing userId");
  // Only an account closed for deletion: the payload alone deletes no one.
  if (!(await UserModel.isPendingDeletion(userId))) return;
  await UserModel.delete(userId);
  logger.info({ userId }, "[user-deletion] deleted a user in the background");
}

/**
 * Retries the deletions that did not finish: accounts closed for deletion
 * that still exist. It takes no other user: one who belongs to no organization
 * may be between sign-up and their first membership, or kept on purpose, and
 * nothing on the row tells those from a removal that lost its delete. Fails
 * when an account still cannot be deleted, so the task's failure metrics and
 * last error show it.
 */
export async function handleUserDeletionSweep(
  _payload?: Record<string, unknown>,
  context?: TaskHandlerContext,
): Promise<void> {
  const now = Date.now();
  const failed: string[] = [];

  const pending = await UserModel.findPendingDeletionIds({
    before: new Date(now - PENDING_GRACE_MS),
    limit: SWEEP_LIMIT,
  });
  for (const userId of pending) {
    if (context?.shutdownSignal?.aborted) return;
    try {
      await UserModel.delete(userId);
      logger.info({ userId }, "[user-deletion] sweep deleted a closed account");
    } catch (err) {
      failed.push(userId);
      logger.error(
        { err, userId },
        "[user-deletion] a closed account still cannot be deleted",
      );
    }
  }

  if (failed.length > 0)
    throw new Error(
      `User deletion still failing for ${failed.length} user(s): ${failed.join(", ")}`,
    );
}
