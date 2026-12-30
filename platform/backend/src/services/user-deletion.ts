import logger from "@/logging";
import UserModel from "@/models/user";
import { softDeletedUsers } from "@/services/soft-deleted-users";
import { taskQueueService } from "@/task-queue";

/**
 * Above this many LLM and tool-call log rows, a user is deleted by the task
 * queue and not by the request that removed them: clearing the user from those
 * rows is most of what a deletion costs. One with some 94,000 of them outlasted
 * a 30 second statement timeout.
 */
const INLINE_LOG_ROW_LIMIT = 1_000;

/**
 * Delete a user, in this call when that is quick and in the background when it
 * is not, or when the delete fails here. A deferred user is closed first: no
 * sign-in, no API access, no sessions, and their email free for reuse (see
 * UserModel.markPendingDeletion). The
 * `user_deletion` task then deletes them, and `user_deletion_sweep` retries it
 * for as long as the row exists. Throws only when the account could be neither
 * deleted nor closed.
 */
export async function deleteUserOrDefer(
  userId: string,
): Promise<"deleted" | "deferred"> {
  if (
    !(await UserModel.hasMoreLogRowsThan({
      userId,
      limit: INLINE_LOG_ROW_LIMIT,
    }))
  ) {
    try {
      await UserModel.delete(userId);
      return "deleted";
    } catch (err) {
      logger.error(
        { err, userId },
        "[user-deletion] could not delete the user in the request; deferring",
      );
    }
  }

  if (!(await UserModel.markPendingDeletion(userId))) return "deleted";
  softDeletedUsers.invalidate(userId);
  try {
    await taskQueueService.enqueue({
      taskType: "user_deletion",
      payload: { userId },
    });
  } catch (err) {
    // The account is closed and marked; the sweep deletes it.
    logger.error(
      { err, userId },
      "[user-deletion] could not queue the deletion; the sweep will run it",
    );
  }
  return "deferred";
}
