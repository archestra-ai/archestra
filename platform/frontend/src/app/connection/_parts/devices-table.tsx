"use client";

// The reader's devices: the computers the app is signed in on. One sign-in
// of the app covers everything a computer does (its agents, the MCP servers
// it runs, its session uploads), so a row is the whole computer, and its one
// action, Revoke, ends all of it. A device that runs MCP servers opens to
// list them, with the error of each one that failed.

import { ChevronRight, Info } from "lucide-react";
import { useState } from "react";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import Link from "@/components/link";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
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
import { desktopMcpServerHref } from "@/lib/mcp/desktop-mcp";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { OsLogo } from "../os-logos";
import {
  deviceAgentsLabel,
  devicePlatformLabel,
  deviceProgramUpdateNotice,
  deviceServerRows,
  deviceServersLabel,
} from "./device-labels";
import { SectionTitle } from "./ready-tiles";
import type { ApprovedComputer } from "./sign-in-approval";

/**
 * Nothing while the reader has no device: the page says how to get one.
 *
 * - `reserve`: the page of a signed-in app. The section keeps its room while
 *   the devices load, so nothing under it moves when they arrive.
 * - `connecting`: the computer whose sign-in the person just approved. It
 *   has a row at once, before its app has signed in.
 */
export function DevicesTable({
  reserve = false,
  connecting = null,
}: {
  reserve?: boolean;
  connecting?: ApprovedComputer | null;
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
  // The devices whose MCP servers are listed.
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());

  const rows = devices.data ?? [];
  if (!devices.isLoadingError && rows.length === 0 && !awaited) {
    if (!(reserve && devices.isPending)) return null;
    return (
      <section aria-labelledby="connect-devices-title" aria-busy>
        <SectionTitle id="connect-devices-title">Your devices</SectionTitle>
        <Skeleton className="mt-3 h-[7.75rem] rounded-2xl" />
      </section>
    );
  }

  const updateNotice =
    rows.map(deviceProgramUpdateNotice).find((notice) => notice !== null) ??
    null;
  const toggle = (id: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <section aria-labelledby="connect-devices-title">
      <SectionTitle id="connect-devices-title">Your devices</SectionTitle>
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
                  <TableHead className="h-12 w-1/4 pl-6 md:pl-6">
                    Device
                  </TableHead>
                  <TableHead className="h-12">Status</TableHead>
                  <TableHead className="h-12">Agents</TableHead>
                  <TableHead className="hidden h-12 md:table-cell">
                    MCP servers
                  </TableHead>
                  <TableHead className="hidden h-12 lg:table-cell">
                    Version
                  </TableHead>
                  <TableHead className="hidden h-12 sm:table-cell">
                    Last active
                  </TableHead>
                  <TableHead className="h-12 pr-6 md:pr-6">
                    <span className="sr-only">Actions</span>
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
                    open={open.has(device.id)}
                    onToggle={() => toggle(device.id)}
                    onRevoke={() => setDeviceToRevoke(device)}
                  />
                ))}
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
      <TableCell colSpan={6} className="text-sm text-muted-foreground">
        Connecting…
      </TableCell>
    </TableRow>
  );
}

function DeviceRow({
  device,
  open,
  onToggle,
  onRevoke,
}: {
  device: ConnectedDevice;
  open: boolean;
  onToggle: () => void;
  onRevoke: () => void;
}) {
  const servers = deviceServersLabel(device);
  // Only a device that reports its MCP servers has any to list.
  const listsServers = servers !== null && device.servers.length > 0;
  const agents = deviceAgentsLabel(device);
  return (
    <>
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
        <TableCell className="text-sm">
          {device.online ? "Online" : "Signed in"}
        </TableCell>
        <TableCell
          className={cn("text-sm", !agents && "text-muted-foreground")}
        >
          {agents ?? "—"}
        </TableCell>
        <TableCell className="hidden text-sm md:table-cell">
          {listsServers ? (
            <Button
              variant="ghost"
              size="sm"
              className="-ml-2.5"
              aria-expanded={open}
              aria-label={
                open
                  ? `Hide the MCP servers of ${device.name}`
                  : `Show the MCP servers of ${device.name}`
              }
              onClick={onToggle}
            >
              <span>
                {servers.running}
                {servers.failed && (
                  <>
                    <span className="text-muted-foreground"> · </span>
                    <span className="font-medium text-destructive">
                      {servers.failed}
                    </span>
                  </>
                )}
              </span>
              <ChevronRight
                className={cn(
                  "transition-transform motion-reduce:transition-none",
                  open && "rotate-90",
                )}
              />
            </Button>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </TableCell>
        <TableCell className="hidden text-sm text-muted-foreground lg:table-cell">
          {device.programVersion ?? "—"}
        </TableCell>
        <TableCell className="hidden text-sm text-muted-foreground sm:table-cell">
          {device.online
            ? "Now"
            : device.lastActiveAt
              ? formatRelativeTimeFromNow(device.lastActiveAt)
              : "Not yet"}
        </TableCell>
        <TableCell className="pr-6 text-right md:pr-6">
          <Button
            variant="outline"
            size="sm"
            aria-label={`Revoke ${device.name}`}
            onClick={onRevoke}
          >
            Revoke
          </Button>
        </TableCell>
      </TableRow>
      {open && listsServers && (
        <TableRow className="hover:bg-transparent">
          <TableCell colSpan={7} className="px-6 py-2 md:px-6">
            <DeviceServers device={device} />
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

/**
 * The MCP servers a device runs. Each opens its page in the MCP Registry, at
 * the connections of that server.
 */
function DeviceServers({ device }: { device: ConnectedDevice }) {
  return (
    <ul aria-label={`MCP servers of ${device.name}`} className="divide-y">
      {deviceServerRows(device.servers).map((server) => (
        <li key={server.catalogId}>
          <Link
            href={desktopMcpServerHref(server.catalogId)}
            className="-mx-2 flex flex-col gap-1 rounded-md px-2 py-2.5 text-sm hover:bg-muted/50"
          >
            <div className="flex items-center gap-2.5">
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  server.failed
                    ? "bg-destructive"
                    : server.running
                      ? "bg-emerald-500"
                      : "bg-muted-foreground/50",
                )}
              />
              <McpCatalogIcon
                icon={server.icon}
                catalogId={server.catalogId}
                size={16}
              />
              <span className="flex min-w-0 flex-wrap items-center gap-x-2.5">
                <span className="font-medium">{server.name}</span>
                {server.state && (
                  <span
                    className={
                      server.failed
                        ? "font-medium text-destructive"
                        : "text-muted-foreground"
                    }
                  >
                    {server.state}
                  </span>
                )}
              </span>
            </div>
            {server.error && (
              <p className="ml-10 text-muted-foreground">{server.error}</p>
            )}
          </Link>
        </li>
      ))}
    </ul>
  );
}
