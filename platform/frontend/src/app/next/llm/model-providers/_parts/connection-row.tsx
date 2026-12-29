"use client";

import { RefreshCw, Unplug } from "lucide-react";
import type * as React from "react";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { ROW_ACTION_CLASS, RowListItem } from "@/components/kit/row-list";
import { Skeleton } from "@/components/kit/skeleton";
import Link from "@/components/link";
import { cn } from "@/lib/utils/tailwind";
import { GatedButton } from "./gated-button";
import type { ConnectionStatus } from "./key-rules";

/**
 * One subscription or plan in its section's list: its mark and name with its
 * status beside it, a grey line when something needs saying, and on the
 * right only what can be done. Connect, Reconnect and Retry, the one thing
 * to do, always show; Manage and Disconnect wait for the pointer, like every
 * row control. The status never sits among the buttons: a chip in a column
 * of buttons differs in size and look from them.
 */
export function ConnectionRow({
  testId,
  icon,
  name,
  note,
  status,
  loading,
  onConnect,
  connectReason,
  onRetry,
  manage,
  disconnect,
}: {
  testId?: string;
  icon: React.ReactNode;
  name: string;
  /** A grey second line, such as who a plan is billed to. */
  note?: React.ReactNode;
  status: ConnectionStatus;
  loading: boolean;
  /** Connect when not connected, Reconnect when the sign-in was refused. */
  onConnect?: () => void;
  /** Why connecting is refused (a missing permission). */
  connectReason?: string | null;
  onRetry?: () => void;
  manage?: {
    href?: string;
    onClick?: () => void;
    reason?: string | null;
  };
  disconnect?: { onClick: () => void; reason: string | null };
}) {
  return (
    <RowListItem
      data-testid={testId}
      icon={icon}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span title={name} className="truncate">
            {name}
          </span>
          {!loading && (
            <ConnectionStatusChip status={status} canConnect={!!onConnect} />
          )}
        </span>
      }
      description={note}
      trailing={
        loading ? (
          <Skeleton className="h-6 w-24" />
        ) : (
          <>
            {(manage || disconnect) && status !== "not-connected" && (
              <div className={cn("flex items-center gap-1", ROW_ACTION_CLASS)}>
                {manage && status === "connected" && (
                  <ManageButton name={name} {...manage} />
                )}
                {disconnect && (
                  <GatedButton
                    variant="ghost"
                    icon
                    aria-label={`Disconnect ${name}`}
                    hint="Disconnect"
                    reason={disconnect.reason}
                    className="text-destructive hover:text-destructive"
                    onClick={disconnect.onClick}
                  >
                    <Unplug aria-hidden />
                  </GatedButton>
                )}
              </div>
            )}
            <NextStep
              status={status}
              onConnect={onConnect}
              connectReason={connectReason}
              onRetry={onRetry}
            />
          </>
        )
      }
    />
  );
}

function ManageButton({
  name,
  href,
  onClick,
  reason,
}: {
  name: string;
  href?: string;
  onClick?: () => void;
  reason?: string | null;
}) {
  if (href && !reason) {
    return (
      <Button asChild aria-label={`Manage ${name}`}>
        <Link href={href}>Manage</Link>
      </Button>
    );
  }
  return (
    <GatedButton
      aria-label={`Manage ${name}`}
      reason={reason}
      onClick={onClick}
    >
      Manage
    </GatedButton>
  );
}

/**
 * The status in words, beside the name. Not connected says nothing where
 * Connect already says it.
 */
function ConnectionStatusChip({
  status,
  canConnect,
}: {
  status: ConnectionStatus;
  canConnect: boolean;
}) {
  if (status === "connected") {
    return (
      <Chip tone="success" dot>
        Connected
      </Chip>
    );
  }
  if (status === "reconnect") {
    return (
      <Chip tone="warning" dot>
        Reconnect required
      </Chip>
    );
  }
  if (status === "error") {
    return (
      <Chip tone="warning" dot>
        Could not check
      </Chip>
    );
  }
  return canConnect ? null : <Chip dot="hollow">Not connected</Chip>;
}

/** The one thing to do next, if there is one: always a button. */
function NextStep({
  status,
  onConnect,
  connectReason,
  onRetry,
}: {
  status: ConnectionStatus;
  onConnect?: () => void;
  connectReason?: string | null;
  onRetry?: () => void;
}) {
  if (status === "error") {
    return onRetry ? (
      <Button type="button" onClick={onRetry}>
        <RefreshCw aria-hidden />
        Retry
      </Button>
    ) : null;
  }
  if (status === "connected") return null;
  return onConnect ? (
    <GatedButton reason={connectReason} onClick={onConnect}>
      {status === "reconnect" ? "Reconnect" : "Connect"}
    </GatedButton>
  ) : null;
}
