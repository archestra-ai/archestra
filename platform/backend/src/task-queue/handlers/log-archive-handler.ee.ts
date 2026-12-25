// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { runLogArchive } from "@/log-archive/archive.ee";

/**
 * Periodic driver for the log archive. A fast no-op while
 * ARCHESTRA_LOG_ARCHIVE_AFTER_DAYS is unset or no organization picked a blob
 * provider. `runLogArchive` records each organization's failure on its own
 * row and never throws, so the periodic chain always reschedules.
 */
export async function handleLogArchive(): Promise<void> {
  await runLogArchive();
}
