import logger from "@/logging";
import NocturneTrajectoryModel from "@/models/nocturne-trajectory";

export async function handleNocturneTrajectoryCleanup(): Promise<void> {
  const deleted = await NocturneTrajectoryModel.sweep();
  logger.info({ deleted }, "[nocturne] Curator trajectories swept");
}
