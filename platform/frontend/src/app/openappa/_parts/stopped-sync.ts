import { formatDate } from "@/lib/utils/date-time";

/** The audit log, narrowed to the event a stopped Git sync leaves. */
export const STOPPED_SYNC_AUDIT_HREF =
  "/audit/logs?action=organization.guardrails_git_sync_stopped";

/** What the overview says of a repository that is saved but no longer pulled. */
export function stoppedSyncText(lastSyncedAt: string | null | undefined) {
  return lastSyncedAt
    ? `Automatic updates are stopped. Last synced ${formatDate({ date: lastSyncedAt, dateFormat: "MMM d, yyyy" })}. Your last synced policy stays active.`
    : "Automatic updates are stopped. Your last synced policy stays active.";
}
