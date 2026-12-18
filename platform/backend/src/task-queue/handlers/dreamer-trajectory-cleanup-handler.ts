import logger from "@/logging";
import DreamerTrajectoryModel, {
  DREAMER_TRAJECTORY_RETENTION_DAYS,
} from "@/models/dreamer-trajectory";

export async function handleDreamerTrajectoryCleanup(): Promise<void> {
  const before = new Date(
    Date.now() - DREAMER_TRAJECTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  );
  const deleted = await DreamerTrajectoryModel.deleteOlderThan(before);
  logger.info(
    { deleted, before: before.toISOString() },
    "[dreamer] Curator trajectories past retention deleted",
  );
}
