"use client";

import {
  KeyRound,
  Laptop,
  LogOut,
  Smartphone,
  Tablet,
  Terminal,
  Trash2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { describeUserAgent } from "@/app/account/_parts/sessions-card";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Pagination } from "@/components/kit/pagination";
import { SelectionAction, SelectionBar } from "@/components/kit/selection-bar";
import { Skeleton } from "@/components/kit/skeleton";
import {
  TABLE_ROW_ACTION_CLASS,
  Table,
  TableBody,
  TableCard,
  TableHeader,
  TableRowSelect,
  TableSelectAll,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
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
import { cn } from "@/lib/utils/tailwind";
import { ACCOUNT_TITLE, useAccountPageTabs } from "../_parts/account-tabs";

type AccountSession = NonNullable<
  ReturnType<typeof useListSessions>["data"]
>[number];

const SIGN_OUT_HREF = "/auth/sign-out";
const DEVICE_ICONS = {
  desktop: Laptop,
  mobile: Smartphone,
  tablet: Tablet,
  cli: Terminal,
};

/** Columns leave as the card narrows, least useful first. */
const COLUMN = {
  signedIn: "hidden @[45rem]:table-cell w-[128px]",
  lastActive: "hidden @md:table-cell w-[128px]",
  expires: "hidden @xl:table-cell w-[128px]",
};

/**
 * Where you're signed in. Other sessions can be revoked one at a time or
 * selected and revoked together; revoking this one signs you out, so it
 * stays its own row's action.
 */
export default function NextAccountSessionsPage() {
  const router = useRouter();
  const tabs = useAccountPageTabs("sessions");
  const { data: session } = useSession();
  // isLoadingError, not isError: a failed background refetch keeps the last
  // good list on screen.
  const {
    data: sessions,
    isPending,
    isLoadingError,
    error,
    refetch,
  } = useListSessions();
  const revoke = useRevokeSessionMutation();
  const bulkRevoke = useBulkRevokeSessions();
  const [pagination, setPagination] = useState({ pageIndex: 0, pageSize: 10 });

  const currentId = session?.session?.id;
  const isCurrent = (row: AccountSession) => row.id === currentId;
  // This device first, then the most recently active.
  const rows = [...(sessions ?? [])].sort(
    (a, b) =>
      Number(b.id === currentId) - Number(a.id === currentId) ||
      new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  );
  const selection = useBulkSelection({
    rows,
    getId: (row) => row.id,
    canSelect: (row) => !isCurrent(row),
    filterSignature: "sessions",
    matchDescription: "your account is signed in to",
  });
  const pageCount = Math.max(1, Math.ceil(rows.length / pagination.pageSize));
  const shownPage = Math.min(pagination.pageIndex, pageCount - 1);
  const pageRows = rows.slice(
    shownPage * pagination.pageSize,
    (shownPage + 1) * pagination.pageSize,
  );
  const pageRowIds = pageRows.map((row) => row.id).join(",");
  const { onPageRowIdsChange } = selection;
  useEffect(() => {
    onPageRowIdsChange(pageRowIds ? pageRowIds.split(",") : []);
  }, [pageRowIds, onPageRowIdsChange]);
  const anySelected = selection.selected.length > 0;
  const pageSelectable = pageRows.filter((row) => !isCurrent(row));
  const pageAllSelected =
    pageSelectable.length > 0 &&
    pageSelectable.every((row) => selection.rowSelection[row.id]);
  const select = (ids: string[], on: boolean) =>
    selection.setRowSelection((current) => {
      const next = { ...current };
      for (const id of ids) {
        if (on) next[id] = true;
        else delete next[id];
      }
      return next;
    });

  const revokeSelected = () =>
    bulkRevoke.mutate(
      selection.selected.map((row) => ({ id: row.id })),
      {
        onSuccess: (outcome) => {
          reportBulkOutcome({
            outcome,
            verb: "Revoked",
            failureVerb: "revoke",
            noun: "session",
          });
          if (outcome.failed.length === 0) selection.clearSelection();
        },
      },
    );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title={ACCOUNT_TITLE} tabs={tabs} />
      <div className={cn(PAGE_COLUMN_CLASS, "space-y-3 pt-8")}>
        {isLoadingError && error instanceof StaleSessionError ? (
          <EmptyCard
            icon={KeyRound}
            // 24 hours mirrors Better Auth's session.freshAge default, pinned
            // by backend/src/auth/list-sessions-freshness.test.ts.
            title="Sign in again to manage your sessions"
            description="For your security, this list is only available for the first 24 hours after you sign in. Sign out and back in to see where your account is signed in."
            action={
              <Button
                type="button"
                variant="primary"
                onClick={() => router.push(SIGN_OUT_HREF)}
              >
                Sign out
              </Button>
            }
          />
        ) : isLoadingError ? (
          <LoadError
            title="Couldn't load your sessions"
            error={error}
            onRetry={() => void refetch()}
          />
        ) : (
          <>
            <SelectionBar
              count={selection.selected.length}
              onClear={selection.clearSelection}
              selectAllMatching={selection.selectAllMatching}
            >
              <SelectionAction
                destructive
                disabled={bulkRevoke.isPending}
                onClick={revokeSelected}
              >
                <Trash2 aria-hidden />
                <span>Revoke</span>
              </SelectionAction>
            </SelectionBar>
            <TableCard aria-busy={isPending || undefined}>
              <Table>
                <TableHeader>
                  <Th>
                    <div className="flex items-center gap-2">
                      <TableSelectAll
                        label="Select all sessions on this page"
                        checked={pageAllSelected}
                        anySelected={anySelected}
                        onCheckedChange={(on) =>
                          select(
                            pageSelectable.map((row) => row.id),
                            on,
                          )
                        }
                      />
                      Device
                    </div>
                  </Th>
                  <Th className={COLUMN.signedIn}>Signed in</Th>
                  <Th className={COLUMN.lastActive}>Last active</Th>
                  <Th className={COLUMN.expires}>Expires</Th>
                  <Th className="w-[56px]">
                    <span className="sr-only">Actions</span>
                  </Th>
                </TableHeader>
                <TableBody>
                  {isPending
                    ? [0, 1, 2].map((index) => (
                        <Tr key={index}>
                          <Td>
                            <div className="flex items-center gap-2">
                              <Skeleton className="size-7" />
                              <Skeleton className="h-4 w-40" />
                            </div>
                          </Td>
                          <Td className={COLUMN.signedIn} />
                          <Td className={COLUMN.lastActive} />
                          <Td className={COLUMN.expires} />
                          <Td />
                        </Tr>
                      ))
                    : pageRows.map((row) => (
                        <SessionRow
                          key={row.id}
                          row={row}
                          current={isCurrent(row)}
                          checked={!!selection.rowSelection[row.id]}
                          anySelected={anySelected}
                          onCheck={(on) => select([row.id], on)}
                          revoking={revoke.isPending}
                          onRevoke={() => {
                            if (isCurrent(row)) router.push(SIGN_OUT_HREF);
                            else revoke.mutate({ token: row.token });
                          }}
                        />
                      ))}
                </TableBody>
              </Table>
              <Pagination
                total={rows.length}
                pageIndex={shownPage}
                pageSize={pagination.pageSize}
                noun="sessions"
                onChange={setPagination}
              />
            </TableCard>
          </>
        )}
      </div>
    </div>
  );
}

function SessionRow({
  row,
  current,
  checked,
  anySelected,
  onCheck,
  revoking,
  onRevoke,
}: {
  row: AccountSession;
  current: boolean;
  checked: boolean;
  anySelected: boolean;
  onCheck: (on: boolean) => void;
  revoking: boolean;
  onRevoke: () => void;
}) {
  const { deviceType, client, os, model } = describeUserAgent(row.userAgent);
  const DeviceIcon = DEVICE_ICONS[deviceType];
  const where = whereText({ os, model, ip: row.ipAddress });
  return (
    <Tr selected={checked}>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={<DeviceIcon aria-hidden />}
            label={`Select session ${row.ipAddress || client}`}
            checked={checked}
            anySelected={anySelected}
            onCheckedChange={current ? undefined : onCheck}
            disabledReason="Use Sign out for your current session"
          />
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <Truncate className="font-medium text-strong">{client}</Truncate>
              {current && <Chip tone="muted">This device</Chip>}
            </div>
            {where && (
              <Truncate className="text-xs text-muted-foreground">
                {where}
              </Truncate>
            )}
          </div>
        </div>
      </Td>
      <Td className={COLUMN.signedIn}>
        <TimeText date={row.createdAt} />
      </Td>
      <Td className={COLUMN.lastActive}>
        <TimeText date={row.updatedAt} />
      </Td>
      <Td className={COLUMN.expires}>
        <TimeText date={row.expiresAt} />
      </Td>
      <Td actions className="pr-4">
        <div className="flex justify-end">
          <Button
            type="button"
            variant="ghost"
            icon
            aria-label={
              current ? "Sign out of this device" : `Revoke ${client} session`
            }
            className={cn(
              "text-destructive hover:text-destructive",
              TABLE_ROW_ACTION_CLASS,
            )}
            disabled={revoking}
            onClick={onRevoke}
          >
            {current ? <LogOut aria-hidden /> : <Trash2 aria-hidden />}
          </Button>
        </div>
      </Td>
    </Tr>
  );
}

/** "macOS on Mac from 10.0.0.1": what it runs on, and where from. */
function whereText({
  os,
  model,
  ip,
}: {
  os: string | null;
  model: string | null;
  ip: string | null | undefined;
}) {
  const device = os && model ? `${os} on ${model}` : (os ?? model);
  if (device && ip) return `${device} from ${ip}`;
  if (ip) return `From ${ip}`;
  return device;
}

/** Relative time, with the exact time on hover. */
function TimeText({ date }: { date: Date | string }) {
  const iso = new Date(date).toISOString();
  return (
    <Tooltip
      content={formatDate({ date: iso, dateFormat: "MMM d, yyyy, h:mm a" })}
    >
      <span className="block truncate text-muted-foreground">
        {formatRelativeTimeFromNow(date)}
      </span>
    </Tooltip>
  );
}
