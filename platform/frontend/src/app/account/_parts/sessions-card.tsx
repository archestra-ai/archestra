"use client";

import type { ColumnDef } from "@tanstack/react-table";
import {
  KeyRound,
  Laptop,
  LogOut,
  Smartphone,
  Tablet,
  Terminal,
  Trash2,
} from "lucide-react";
import { UAParser } from "ua-parser-js";
import { QueryLoadError } from "@/components/query-load-error";
import { TableRowActions } from "@/components/table-row-actions";
import { Badge } from "@/components/ui/badge";
import { BulkActions } from "@/components/ui/bulk-actions-bar";
import { createSelectColumn } from "@/components/ui/bulk-select-column";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useSession } from "@/lib/auth/auth.query";
import {
  StaleSessionError,
  useBulkRevokeSessions,
  useListSessions,
  useRevokeSessionMutation,
} from "@/lib/auth/sessions.query";
import { reportBulkOutcome } from "@/lib/bulk-action";
import { useBulkSelection } from "@/lib/hooks/use-bulk-selection";
import { useRouter } from "@/lib/navigation";
import { formatDate, formatRelativeTimeFromNow } from "@/lib/utils/date-time";

type AccountSession = NonNullable<
  ReturnType<typeof useListSessions>["data"]
>[number];

/**
 * The account's active sessions, as a table so it reads like every other list
 * in settings. Other sessions can be revoked individually or in a batch;
 * revoking the current one signs the user out and so stays a row action.
 */
export function SessionsCard() {
  const router = useRouter();
  const { data: session } = useSession();
  // isLoadingError, not isError: a failed background refetch keeps the last
  // good list on screen rather than replacing a working card with an error.
  const {
    data: sessions,
    isFetching,
    isLoadingError,
    error,
    refetch,
  } = useListSessions();
  const revokeSession = useRevokeSessionMutation();
  const bulkRevoke = useBulkRevokeSessions();

  const currentSessionId = session?.session?.id;
  const isCurrent = (row: AccountSession) => row.id === currentSessionId;

  // This device first, then the most recently active.
  const rows = [...(sessions ?? [])].sort(
    (a, b) =>
      Number(b.id === currentSessionId) - Number(a.id === currentSessionId) ||
      new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  );
  const {
    rowSelection,
    setRowSelection,
    onPageRowIdsChange,
    clearSelection,
    selected,
    selectAllMatching,
  } = useBulkSelection({
    rows,
    getId: (row) => row.id,
    canSelect: (row) => !isCurrent(row),
    // Sessions carry no filters, so the escalation never needs invalidating.
    filterSignature: "sessions",
    matchDescription: "your account is signed in to",
  });

  const selectedSessions = selected.map((row) => ({ id: row.id }));

  const columns: ColumnDef<AccountSession>[] = [
    createSelectColumn<AccountSession>({
      rowLabel: (row) => `Select session ${row.ipAddress || row.id}`,
      allLabel: "Select all sessions on this page",
      // Signing yourself out is the row's own action; doing it inside a batch
      // would kill the request revoking the rest.
      canSelect: (row) => !isCurrent(row),
      disabledReason: () => "Use Sign out for your current session",
    }),
    {
      id: "device",
      header: "Device",
      size: 320,
      cell: ({ row }) => {
        const { deviceType, client, platform } = describeUserAgent(
          row.original.userAgent,
        );
        const DeviceIcon = DEVICE_ICONS[deviceType];
        // An unknown IP is left out rather than spelled out.
        const details = [platform, row.original.ipAddress]
          .filter(Boolean)
          .join(" · ");
        return (
          <div className="flex items-center gap-3">
            <DeviceIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="truncate text-sm font-medium">{client}</span>
                {isCurrent(row.original) && (
                  <Badge variant="secondary">This device</Badge>
                )}
              </div>
              {details && (
                <div className="truncate text-xs text-muted-foreground">
                  {details}
                </div>
              )}
            </div>
          </div>
        );
      },
    },
    {
      id: "signed-in",
      header: "Signed in",
      size: 140,
      cell: ({ row }) => <TimeCell date={row.original.createdAt} />,
    },
    {
      id: "last-active",
      header: "Last active",
      size: 140,
      cell: ({ row }) => <TimeCell date={row.original.updatedAt} />,
    },
    {
      id: "expires",
      header: "Expires",
      size: 130,
      cell: ({ row }) => <TimeCell date={row.original.expiresAt} />,
    },
    {
      id: "actions",
      header: "Actions",
      size: 90,
      cell: ({ row }) => (
        <TableRowActions
          itemName={row.original.ipAddress || "this session"}
          actions={[
            {
              icon: isCurrent(row.original) ? (
                <LogOut className="h-4 w-4" />
              ) : (
                <Trash2 className="h-4 w-4" />
              ),
              label: isCurrent(row.original) ? "Sign out" : "Revoke",
              variant: "destructive" as const,
              disabled: revokeSession.isPending,
              onClick: () => {
                if (isCurrent(row.original)) {
                  router.push("/auth/sign-out");
                  return;
                }
                revokeSession.mutate({ token: row.original.token });
              },
            },
          ]}
        />
      ),
    },
  ];

  return (
    <section className="w-full space-y-4">
      {isLoadingError && error instanceof StaleSessionError ? (
        <Empty className="py-6">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <KeyRound />
            </EmptyMedia>
            <EmptyTitle>Sign in again to manage your sessions</EmptyTitle>
            <EmptyDescription>
              {/* 24 hours mirrors Better Auth's session.freshAge default,
                    pinned by backend/src/auth/list-sessions-freshness.test.ts */}
              For your security, this list is only available for the first 24
              hours after you sign in. Sign out and back in to see where your
              account is signed in.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button
              variant="outline"
              onClick={() => router.push("/auth/sign-out")}
            >
              Sign Out
            </Button>
          </EmptyContent>
        </Empty>
      ) : isLoadingError ? (
        <QueryLoadError
          className="py-6"
          title="Couldn't load your sessions"
          onRetry={() => refetch()}
        />
      ) : (
        <>
          <BulkActions
            reserveSpace={false}
            count={selectedSessions.length}
            noun="session"
            onClear={clearSelection}
            selectAllMatching={selectAllMatching}
            busy={bulkRevoke.isPending}
          >
            <Button
              variant="destructive"
              size="sm"
              onClick={() =>
                bulkRevoke.mutate(selectedSessions, {
                  onSuccess: (outcome) => {
                    reportBulkOutcome({
                      outcome,
                      verb: "Revoked",
                      failureVerb: "revoke",
                      noun: "session",
                    });
                    if (outcome.failed.length === 0) clearSelection();
                  },
                })
              }
            >
              <span>Revoke</span>
            </Button>
          </BulkActions>

          <DataTable
            columns={columns}
            data={rows}
            getRowId={(row) => row.id}
            rowSelection={rowSelection}
            onRowSelectionChange={setRowSelection}
            onPageRowIdsChange={onPageRowIdsChange}
            hideSelectedCount
            isLoading={isFetching}
            emptyMessage="No active sessions."
            hidePaginationWhenSinglePage
            fixedWidthColumnIds={[
              "signed-in",
              "last-active",
              "expires",
              "actions",
            ]}
            flexibleColumnIds={["device"]}
          />
        </>
      )}
    </section>
  );
}

type DeviceType = "desktop" | "mobile" | "tablet" | "cli";

const DEVICE_ICONS = {
  desktop: Laptop,
  mobile: Smartphone,
  tablet: Tablet,
  cli: Terminal,
} satisfies Record<DeviceType, typeof Laptop>;

/** Relative time in the cell, the exact timestamp on hover. */
function TimeCell({ date }: { date: Date | string }) {
  const iso = new Date(date).toISOString();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="text-sm text-muted-foreground">
          {formatRelativeTimeFromNow(date)}
        </span>
      </TooltipTrigger>
      <TooltipContent>
        {formatDate({ date: iso, dateFormat: "MMM d, yyyy, h:mm a" })}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Splits a user agent into the client ("Chrome 131") and where it runs
 * ("macOS · Mac"). OS versions are left out: browsers freeze them (every Mac
 * reports 10.15.7), so they would be wrong more often than right.
 */
export function describeUserAgent(userAgent: string | null | undefined): {
  deviceType: DeviceType;
  client: string;
  platform: string | null;
  /** The parts of `platform`: the OS ("macOS") and the device ("Mac"). */
  os: string | null;
  model: string | null;
} {
  if (!userAgent) {
    return {
      deviceType: "desktop",
      client: "Unknown device",
      platform: null,
      os: null,
      model: null,
    };
  }

  const parsed = UAParser(userAgent);
  const browser = [parsed.browser.name, parsed.browser.major]
    .filter(Boolean)
    .join(" ");

  // No browser and no OS: a command-line or API client such as "curl/8.7.1".
  if (!browser && !parsed.os.name) {
    return {
      deviceType: "cli",
      client: userAgent.split(" ")[0].replace("/", " "),
      platform: null,
      os: null,
      model: null,
    };
  }

  const os = parsed.os.name === "Mac OS" ? "macOS" : parsed.os.name;
  const model = [parsed.device.vendor, parsed.device.model]
    .filter(Boolean)
    .join(" ")
    .replace("Apple Macintosh", "Mac")
    .replace(/^Apple /, "");
  const platform = [os, model].filter(Boolean).join(" · ");

  return {
    deviceType:
      parsed.device.type === "mobile"
        ? "mobile"
        : parsed.device.type === "tablet"
          ? "tablet"
          : "desktop",
    client: browser || os || userAgent,
    platform: platform || null,
    os: os || null,
    model: model || null,
  };
}
