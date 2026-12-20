"use client";

// The reader's devices: the computers the app is signed in on. One sign-in
// of the app covers everything a computer does (its agents, the MCP servers
// it runs, its session uploads), so a row is the whole computer, and its one
// action, Revoke, ends all of it.

import { Info, Monitor } from "lucide-react";
import { useEffect, useState } from "react";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  type ConnectedDevice,
  useConnectedDevices,
  useRevokeConnectedDevice,
} from "@/lib/connected-device.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { OsLogo } from "../os-logos";
import {
  devicePlatformLabel,
  deviceProgramUpdateNotice,
} from "./device-labels";
import { SectionTitle } from "./ready-tiles";
import type { ApprovedComputer } from "./sign-in-approval";

/**
 * Nothing while the reader has no device and the page gives no way to a
 * new one here: it then says how to get the app in its own card.
 *
 * - `reserve`: the page of a signed-in app. The section keeps its room while
 *   the devices load, so nothing under it moves when they arrive.
 * - `connecting`: the computer whose sign-in the person just approved. It
 *   has a row at once, before its app has signed in; `onConnected` runs
 *   once that computer is listed.
 * - `newDevice`: the last row of the table, the way to one more device.
 *   With it the table shows also with no device to list.
 */
export function DevicesTable({
  reserve = false,
  connecting = null,
  lastColumn = "sm:w-60",
  newDevice = null,
  onConnected,
}: {
  reserve?: boolean;
  connecting?: ApprovedComputer | null;
  onConnected?: () => void;
  /**
   * The width of the last column from a narrow page up: the one of the
   * agents table under it ({@link lastActiveColumn}), so the two "Last
   * active" stand in one line.
   */
  lastColumn?: string;
  /** The last row: a table row, "Connect new device". */
  newDevice?: React.ReactNode;
}) {
  const appName = useAppName();
  const listed = useConnectedDevices().data;
  const arrived =
    connecting !== null &&
    (listed?.some((device) => isComputer(device, connecting)) ?? false);
  useEffect(() => {
    if (arrived) onConnected?.();
  }, [arrived, onConnected]);
  // Read every second until the approved computer is listed.
  const awaited = connecting !== null && !arrived;
  const devices = useConnectedDevices({ soon: awaited });
  const revoke = useRevokeConnectedDevice();
  const [revokeDialog, setRevokeDialog] = useState<{
    device: ConnectedDevice;
    open: boolean;
  } | null>(null);

  const title = (
    <SectionTitle id="connect-devices-title">Your devices</SectionTitle>
  );
  const rows = devices.data ?? [];
  if (!devices.isLoadingError && rows.length === 0 && !awaited) {
    if (reserve && devices.isPending)
      return (
        <section aria-labelledby="connect-devices-title" aria-busy>
          {title}
          <Skeleton className="mt-3 h-[7.75rem] rounded-2xl" />
        </section>
      );
    // No device to list: the row for a new one still has its table.
    if (!newDevice) return null;
  }

  const updateNotice =
    rows.map(deviceProgramUpdateNotice).find((notice) => notice !== null) ??
    null;

  return (
    <section aria-labelledby="connect-devices-title">
      {title}
      {devices.isLoadingError ? (
        <QueryLoadError
          className="mt-3"
          title="Your devices could not be loaded"
          error={devices.error}
          onRetry={() => devices.refetch()}
        />
      ) : (
        <>
          {updateNotice && (
            <InlineNotice variant="info" className="mt-3">
              <Info />
              <span className="font-medium">{updateNotice.title}</span>
              <InlineNoticeText>
                <span>{updateNotice.text.before}</span>
                <code className="font-mono">{updateNotice.text.command}</code>
                <span>{updateNotice.text.after}</span>
              </InlineNoticeText>
            </InlineNotice>
          )}
          <div className="mt-3 overflow-hidden rounded-2xl border bg-card shadow-xs">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="h-12 pl-6 md:pl-6">Device</TableHead>
                  {/* Revoke is in the same cell, at the right edge. On a
                      phone the cell has the button alone. */}
                  <TableHead className={cn("h-12 w-24", lastColumn)}>
                    <span className="hidden sm:inline">Last active</span>
                    <span className="sr-only sm:hidden">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {awaited && connecting && (
                  <ConnectingRow computer={connecting} />
                )}
                {rows.map((device) => (
                  <DeviceRow
                    key={device.id}
                    device={device}
                    onRevoke={() => setRevokeDialog({ device, open: true })}
                  />
                ))}
                {newDevice}
              </TableBody>
            </Table>
          </div>
        </>
      )}
      <DeleteConfirmDialog
        open={revokeDialog?.open ?? false}
        onOpenChange={(next) => {
          if (!next)
            setRevokeDialog((prev) => (prev ? { ...prev, open: false } : null));
        }}
        title={`Revoke ${revokeDialog?.device.name ?? "device"}?`}
        description={`Signs out and disconnects this device from ${appName}. You can reconnect anytime.`}
        headerClassName="border-b-0 pb-2 text-left [&_[data-slot=dialog-title]]:pr-8 [&_[data-slot=dialog-title]]:leading-snug"
        isPending={revoke.isPending}
        confirmLabel="Revoke"
        pendingLabel="Revoking…"
        onConfirm={() => {
          if (!revokeDialog?.open) return;
          const targetId = revokeDialog.device.id;
          revoke.mutate(targetId, {
            onSuccess: () =>
              setRevokeDialog((prev) =>
                prev?.device.id === targetId ? { ...prev, open: false } : prev,
              ),
          });
        }}
      />
    </section>
  );
}

/** The same computer, by the name and the system its app reports. */
export function isComputer(
  device: ConnectedDevice,
  computer: ApprovedComputer,
): boolean {
  return (
    computer.name !== null &&
    device.name.trim().toLowerCase() === computer.name.trim().toLowerCase() &&
    (computer.platform === null || device.platform === computer.platform)
  );
}

/** The computer of an approved sign-in, until its app has signed in. */
function ConnectingRow({ computer }: { computer: ApprovedComputer }) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell className="py-4 pl-6 md:pl-6">
        <div className="flex items-center gap-3">
          <span className="relative shrink-0">
            <span className="flex size-10 items-center justify-center rounded-[10px] border bg-muted">
              {computer.platform && (
                <OsLogo os={computer.platform} className="size-5" />
              )}
            </span>
            <span
              aria-hidden
              className="absolute -right-0.5 -bottom-0.5 size-3 animate-pulse rounded-full bg-amber-500 ring-2 ring-card motion-reduce:animate-none"
            />
          </span>
          <p className="min-w-0 truncate font-semibold">
            {computer.name ?? "This computer"}
          </p>
        </div>
      </TableCell>
      <TableCell className="text-sm text-muted-foreground">
        Connecting…
      </TableCell>
    </TableRow>
  );
}

function DeviceRow({
  device,
  onRevoke,
}: {
  device: ConnectedDevice;
  onRevoke: () => void;
}) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell className="py-4 pl-6 md:pl-6">
        <div className="flex items-center gap-3">
          {/* The dot on the logo, as an agent has it. */}
          <span className="relative shrink-0">
            <span className="flex size-10 items-center justify-center rounded-[10px] border bg-muted">
              {device.platform ? (
                <OsLogo os={device.platform} className="size-5" />
              ) : (
                <Monitor aria-hidden className="size-5 text-muted-foreground" />
              )}
              <span className="sr-only">
                {devicePlatformLabel(device.platform)}
              </span>
            </span>
            <span
              aria-hidden
              className={cn(
                "absolute -right-0.5 -bottom-0.5 size-3 rounded-full ring-2 ring-card",
                device.online ? "bg-emerald-500" : "bg-muted-foreground/50",
              )}
            />
          </span>
          <p className="min-w-0 truncate font-semibold">{device.name}</p>
        </div>
      </TableCell>
      <TableCell className="pr-6 md:pr-6">
        <div className="flex items-center justify-end gap-3 sm:justify-between">
          <span className="hidden min-w-0 truncate text-sm text-muted-foreground sm:inline">
            {device.online
              ? "Now"
              : device.lastActiveAt
                ? formatRelativeTimeFromNow(device.lastActiveAt, {
                    strict: true,
                  })
                : "Not yet"}
          </span>
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            aria-label={`Revoke ${device.name}`}
            onClick={onRevoke}
          >
            Revoke
          </Button>
        </div>
      </TableCell>
    </TableRow>
  );
}
