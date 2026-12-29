"use client";

import { Download, LogIn } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog, Dialog } from "@/components/kit/dialog";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import {
  ROW_ACTION_CLASS,
  RowList,
  RowListAdd,
  RowListItem,
} from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import { Skeleton, Spinner } from "@/components/kit/skeleton";
import {
  type ConnectedDevice,
  useConnectedDevices,
  useRevokeConnectedDevice,
} from "@/lib/connected-device.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import {
  devicePlatformLabel,
  deviceProgramUpdateNotice,
} from "../../../connection/_parts/device-labels";
import { isComputer } from "../../../connection/_parts/devices-table";
import type { ApprovedComputer } from "../../../connection/_parts/sign-in-approval";
import { useAppWays } from "../../../connection/_parts/use-app-ways";
import type { ConnectOverview } from "../../../connection/_parts/use-connect-overview";
import {
  PROGRAM_NAME,
  programTargetOs,
} from "../../../connection/connect-program.utils";
import { OsLogo } from "../../../connection/os-logos";
import { CliCommand } from "./connect-setup";

const TITLE = "Your devices";

/**
 * The computers the app is signed in on. One sign-in covers everything a
 * computer does (its agents, its MCP servers, its session uploads), so a
 * row is the whole computer and Revoke ends all of it.
 *
 * Without `reserve` (the page before the app signs in) the section shows
 * only when there is a device to list, and has no "Connect new device":
 * the setup above is that way. `connecting` is the computer whose sign-in
 * the person just approved; it has a row until its app is listed, and
 * `onConnected` runs then.
 */
export function DevicesSection({
  overview,
  reserve = false,
  connecting = null,
  onConnected,
}: {
  overview: ConnectOverview;
  reserve?: boolean;
  connecting?: ApprovedComputer | null;
  onConnected?: () => void;
}) {
  const appName = useAppName();
  const listed = useConnectedDevices().data;
  const arrived =
    connecting !== null &&
    (listed?.some((device) => isComputer(device, connecting)) ?? false);
  useEffect(() => {
    if (arrived) onConnected?.();
  }, [arrived, onConnected]);
  const awaited = connecting !== null && !arrived;
  const devices = useConnectedDevices({ soon: awaited });
  const revoke = useRevokeConnectedDevice();
  const [revoking, setRevoking] = useState<ConnectedDevice | null>(null);
  const [adding, setAdding] = useState(false);
  // The way to one more device, on the page of a signed-in app.
  const canAdd = reserve && overview.appOffered;

  const rows = devices.data ?? [];
  if (!devices.isLoadingError && rows.length === 0 && !awaited) {
    if (reserve && devices.isPending)
      return (
        <Section title={TITLE}>
          <Skeleton aria-busy className="h-24 w-full" />
        </Section>
      );
    if (!canAdd) return null;
  }

  const updateNotice =
    rows.map(deviceProgramUpdateNotice).find((notice) => notice !== null) ??
    null;

  return (
    <Section title={TITLE}>
      {devices.isLoadingError ? (
        <LoadError
          variant="inline"
          title="Your devices could not be loaded"
          error={devices.error}
          onRetry={() => devices.refetch()}
        />
      ) : (
        <div className="flex flex-col gap-3">
          {updateNotice && (
            <Notice tone="info" title={updateNotice.title}>
              <span>{updateNotice.text.before}</span>
              <code className="font-mono">{updateNotice.text.command}</code>
              <span>{updateNotice.text.after}</span>
            </Notice>
          )}
          <RowList
            add={
              canAdd && (
                <RowListAdd
                  onClick={() => {
                    setAdding(true);
                    overview.watchForApp();
                  }}
                >
                  Connect new device
                </RowListAdd>
              )
            }
          >
            {awaited && connecting && (
              <RowListItem
                key="connecting"
                icon={<Spinner />}
                title={connecting.name ?? "This computer"}
                description="Connecting…"
              />
            )}
            {rows.map((device) => (
              <RowListItem
                key={device.id}
                icon={
                  <>
                    <OsLogo os={device.platform} className="size-4" />
                    <span className="sr-only">
                      {devicePlatformLabel(device.platform)}
                    </span>
                  </>
                }
                title={
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate">{device.name}</span>
                    {device.online && (
                      <Chip tone="success" dot>
                        Online
                      </Chip>
                    )}
                  </span>
                }
                description={
                  device.online
                    ? undefined
                    : device.lastActiveAt
                      ? `Last active ${formatRelativeTimeFromNow(
                          device.lastActiveAt,
                          { strict: true },
                        )}`
                      : "Not active yet"
                }
                trailing={
                  <Button
                    variant="ghost"
                    size="sm"
                    className={ROW_ACTION_CLASS}
                    aria-label={`Revoke ${device.name}`}
                    onClick={() => setRevoking(device)}
                  >
                    Revoke
                  </Button>
                }
              />
            ))}
          </RowList>
        </div>
      )}
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => {
          if (!open) setRevoking(null);
        }}
        title={`Revoke ${revoking?.name ?? "device"}?`}
        description={`Signs out and disconnects this device from ${appName}. You can reconnect anytime.`}
        isPending={revoke.isPending}
        confirmLabel="Revoke"
        pendingLabel="Revoking…"
        onConfirm={() => {
          if (!revoking) return;
          const targetId = revoking.id;
          revoke.mutate(targetId, {
            onSuccess: () =>
              setRevoking((current) =>
                current?.id === targetId ? null : current,
              ),
          });
        }}
      />
      {canAdd && (
        <NewDeviceDialog
          open={adding}
          onOpenChange={setAdding}
          overview={overview}
        />
      )}
    </Section>
  );
}

/**
 * One more device: this computer, which has the app, connects with its
 * link; another gets the app as a download or with the CLI's command.
 */
function NewDeviceDialog({
  open,
  onOpenChange,
  overview,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  overview: ConnectOverview;
}) {
  const { target, file, connectLink, connect } = useAppWays(overview);
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Connect new device"
      description={`Get the ${PROGRAM_NAME} app on the device, or run one command there.`}
      size="lg"
      footer={
        <Button type="button" onClick={() => onOpenChange(false)}>
          Done
        </Button>
      }
    >
      <div className="flex flex-col gap-6">
        <div className="flex flex-wrap gap-2">
          {file && (
            <Button asChild>
              <a
                href={file.href}
                download={file.fileName}
                onClick={() => overview.watchForApp()}
              >
                <Download aria-hidden />
                {`Get the ${PROGRAM_NAME} app`}
              </a>
            </Button>
          )}
          {connectLink && (
            <Button asChild>
              <a
                href={connectLink}
                onClick={(event) => {
                  event.preventDefault();
                  connect();
                }}
              >
                <LogIn aria-hidden />
                Connect this computer
              </a>
            </Button>
          )}
        </div>
        <CliCommand
          defaultWindows={programTargetOs(target) === "windows"}
          onUse={() => overview.watchForApp()}
        />
      </div>
    </Dialog>
  );
}
