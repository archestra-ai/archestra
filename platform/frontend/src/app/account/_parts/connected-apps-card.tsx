"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { AppWindow, Unplug } from "lucide-react";
import { QueryLoadError } from "@/components/query-load-error";
import { TableRowActions } from "@/components/table-row-actions";
import { DataTable } from "@/components/ui/data-table";
import {
  type ConnectedClient,
  useConnectedClients,
  useDisconnectConnectedClient,
} from "@/lib/connected-client.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";

/** The anchor other settings pages link to. */
export const CONNECTED_APPS_ANCHOR = "connected-apps";

/**
 * The apps and agents signed in as the user: coding agents connected on the
 * Connect page, MCP clients signed in to a gateway, and the command-line
 * program. They sit under the browser sessions because both answer the same
 * question: what is signed in as me, and how do I end it.
 */
export function ConnectedAppsCard() {
  const {
    data: apps,
    isFetching,
    isLoadingError,
    refetch,
  } = useConnectedClients();
  const disconnect = useDisconnectConnectedClient();

  const columns: ColumnDef<ConnectedClient>[] = [
    {
      id: "app",
      header: "App",
      size: 320,
      cell: ({ row }) => (
        <div className="flex items-center gap-3">
          <AppWindow className="h-4 w-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <div className="truncate text-sm font-medium">
              {row.original.name}
            </div>
            {row.original.deviceNames.length > 0 && (
              <div className="truncate text-xs text-muted-foreground">
                {row.original.deviceNames.join(", ")}
              </div>
            )}
          </div>
        </div>
      ),
    },
    {
      id: "connected",
      header: "Connected",
      size: 130,
      cell: ({ row }) => (
        <span className="text-sm text-muted-foreground">
          {formatRelativeTimeFromNow(row.original.lastConnectedAt)}
        </span>
      ),
    },
    {
      id: "last-used",
      header: "Last used",
      size: 130,
      cell: ({ row }) => (
        <span className="text-sm text-muted-foreground">
          {row.original.lastSeenAt
            ? formatRelativeTimeFromNow(row.original.lastSeenAt)
            : "-"}
        </span>
      ),
    },
    {
      id: "actions",
      header: "Actions",
      size: 90,
      cell: ({ row }) => (
        <TableRowActions
          itemName={row.original.name}
          actions={[
            {
              icon: <Unplug className="h-4 w-4" />,
              label: "Disconnect",
              variant: "destructive" as const,
              disabled: disconnect.isPending,
              onClick: () => disconnect.mutate(row.original.clientId),
            },
          ]}
        />
      ),
    },
  ];

  return (
    <section
      id={CONNECTED_APPS_ANCHOR}
      className="w-full scroll-mt-6 space-y-4"
    >
      <div className="space-y-1">
        <h2 className="text-base font-semibold">Connected apps</h2>
        <p className="text-sm text-muted-foreground">
          Apps and agents that are signed in as you. Disconnect one to end its
          access.
        </p>
      </div>
      {isLoadingError ? (
        <QueryLoadError
          className="py-6"
          title="Couldn't load your connected apps"
          onRetry={() => refetch()}
        />
      ) : (
        <DataTable
          columns={columns}
          data={apps ?? []}
          getRowId={(row) => row.clientId}
          isLoading={isFetching}
          emptyMessage="No connected apps."
          hidePaginationWhenSinglePage
          resetPageKey="connected-apps"
          fixedWidthColumnIds={["connected", "last-used", "actions"]}
          flexibleColumnIds={["app"]}
        />
      )}
    </section>
  );
}
