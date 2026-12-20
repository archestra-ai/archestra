import type { archestraApiTypes } from "@archestra/shared";
import { Chip } from "@/components/kit/chip";

type SyncStatus = NonNullable<
  archestraApiTypes.GetConnectorsResponses["200"]["data"][number]["lastSyncStatus"]
>;

type ChipTone = "neutral" | "success" | "warning" | "info" | "destructive";

/** A sync run's or a connector's last sync status, in words. */
export function SyncStatusChip({ status }: { status: string | null }) {
  const { label, tone } = status
    ? (STATUS[status as SyncStatus] ?? { label: status, tone: "neutral" })
    : { label: "Never synced", tone: "neutral" as const };
  return (
    <Chip tone={tone} dot={tone !== "neutral" ? true : undefined}>
      {label}
    </Chip>
  );
}

/**
 * Whether a connector is doing its job, as on the old page's pill: syncing,
 * queued, last sync failed, paused, or active.
 */
export function ConnectorStateChip({
  enabled,
  lastSyncStatus,
}: {
  enabled: boolean;
  lastSyncStatus: SyncStatus | null;
}) {
  const { label, tone } = connectorState({ enabled, lastSyncStatus });
  return (
    <Chip tone={tone} dot={tone === "neutral" ? "hollow" : true}>
      {label}
    </Chip>
  );
}

export function connectorState({
  enabled,
  lastSyncStatus,
}: {
  enabled: boolean;
  lastSyncStatus: SyncStatus | null;
}): { label: string; tone: ChipTone } {
  if (lastSyncStatus === "running") return { label: "Syncing", tone: "info" };
  if (lastSyncStatus === "queued")
    return { label: "Sync queued", tone: "info" };
  if (lastSyncStatus === "failed")
    return { label: "Last sync failed", tone: "destructive" };
  if (!enabled) return { label: "Paused", tone: "neutral" };
  return { label: "Active", tone: "success" };
}

// ===

const STATUS: Record<SyncStatus, { label: string; tone: ChipTone }> = {
  queued: { label: "Queued", tone: "info" },
  running: { label: "Running", tone: "info" },
  success: { label: "Success", tone: "success" },
  failed: { label: "Failed", tone: "destructive" },
  completed_with_errors: { label: "Completed with errors", tone: "warning" },
  // Ran cleanly and indexed nothing: nearly always a connector pointed
  // somewhere it cannot see, so it is a warning, not a success.
  no_documents: { label: "No documents", tone: "warning" },
  partial: { label: "Partial", tone: "warning" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  superseded: { label: "Superseded", tone: "neutral" },
};
