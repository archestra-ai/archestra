import logger from "@/logging";
import DreamerTrajectoryModel from "@/models/dreamer-trajectory";

export async function handleDreamerTrajectoryCleanup(): Promise<void> {
  const deleted = await DreamerTrajectoryModel.sweep();
  logger.info({ deleted }, "[dreamer] Curator trajectories swept");
}
