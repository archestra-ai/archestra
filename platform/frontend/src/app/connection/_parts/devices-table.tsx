"use client";

// The reader's devices: the computers the app is signed in on. One sign-in
// of the app covers everything a computer does (its agents, the MCP servers
// it runs, its session uploads), so a row is the whole computer, and its one
// action, Revoke, ends all of it.

import { ChevronDown, Info, Plus } from "lucide-react";
import { useState } from "react";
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
import { UnstyledButton } from "@/components/ui/unstyled-button";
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
 *   has a row at once, before its app has signed in.
 * - `newDevice`: the way to one more device (the actions of the app). The
 *   table then always ends with the row "Connect new device", also with no
 *   device to list, and the row opens to show this under its label.
 */
export function DevicesTable({
  reserve = false,
  connecting = null,
  lastColumn = "sm:w-60",
  newDevice = null,
}: {
  reserve?: boolean;
  connecting?: ApprovedComputer | null;
  /**
   * The width of the last column from a narrow page up: the one of the
   * agents table under it ({@link lastActiveColumn}), so the two "Last
   * active" stand in one line.
   */
  lastColumn?: string;
  /** What the last row, "Connect new device", opens. */
  newDevice?: React.ReactNode;
}) {
  const appName = useAppName();
  const listed = useConnectedDevices().data;
  // Read every second until the approved computer is listed.
  const awaited =
    connecting !== null &&
    !listed?.some((device) => isComputer(device, connecting));
  const devices = useConnectedDevices({ soon: awaited });
  const revoke = useRevokeConnectedDevice();
  const [deviceToRevoke, setDeviceToRevoke] = useState<ConnectedDevice | null>(
    null,
  );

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
                    onRevoke={() => setDeviceToRevoke(device)}
                  />
                ))}
                {newDevice && <NewDeviceRow>{newDevice}</NewDeviceRow>}
              </TableBody>
            </Table>
          </div>
        </>
      )}
      <DeleteConfirmDialog
        open={deviceToRevoke !== null}
        onOpenChange={(next) => {
          if (!next) setDeviceToRevoke(null);
        }}
        title="Revoke device"
        description={`The app on "${deviceToRevoke?.name ?? ""}" is signed out of ${appName}. Its agents, MCP servers and session uploads stop working with ${appName} until you log in from the app on that computer again.`}
        isPending={revoke.isPending}
        confirmLabel="Revoke"
        pendingLabel="Revoking..."
        onConfirm={() => {
          if (!deviceToRevoke) return;
          revoke.mutate(deviceToRevoke.id, {
            onSuccess: () => setDeviceToRevoke(null),
          });
        }}
      />
    </section>
  );
}

/**
 * The last row of the devices: the way to one more. It opens in its place,
 * under its own line, so nothing over it moves.
 */
function NewDeviceRow({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell colSpan={2} className="p-0 md:p-0">
        <UnstyledButton
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex w-full items-center gap-3 px-6 py-4 text-left transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
        >
          {/* Where a device has its logo. */}
          <span className="flex size-10 shrink-0 items-center justify-center rounded-[10px] border border-dashed text-muted-foreground">
            <Plus aria-hidden className="size-5" />
          </span>
          <span className="font-semibold">Connect new device</span>
          <ChevronDown
            aria-hidden
            className={cn(
              "ml-auto size-4 text-muted-foreground transition-transform motion-reduce:transition-none",
              open && "rotate-180",
            )}
          />
        </UnstyledButton>
        {/* Under the label, at its left edge. */}
        {open && <div className="pt-1 pr-6 pb-5 pl-[4.75rem]">{children}</div>}
      </TableCell>
    </TableRow>
  );
}

/** The same computer, by the name and the system its app reports. */
function isComputer(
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
              <OsLogo os={device.platform} className="size-5" />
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
