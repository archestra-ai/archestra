"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { useState } from "react";
import { DataTable } from "@/components/ui/data-table";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useAppName } from "@/lib/hooks/use-app-name";
import { HarnessIcons } from "./harness-icons";
import type { MyAiServer } from "./my-ai.query";
import {
  allRows,
  byOutcome,
  harnessesOf,
  isServerLeftAlone,
  serverAddress,
  serverPlaces,
  serverStatus,
} from "./my-ai.utils";
import { ServerSheet } from "./server-sheet";

/** The MCP servers, one row each however many harnesses have it. */
export function ServersTab({ servers }: { servers: MyAiServer[] }) {
  const appName = useAppName();
  const [open, setOpen] = useState<MyAiServer | null>(null);
  const columns: ColumnDef<MyAiServer>[] = [
    {
      id: "server",
      header: "Server",
      size: 380,
      cell: ({ row }) => (
        <div className="min-w-0">
          <UnstyledButton
            className="font-medium hover:underline"
            onClick={(event) => {
              event.stopPropagation();
              setOpen(row.original);
            }}
          >
            {row.original.name}
          </UnstyledButton>
          <p className="truncate text-muted-foreground">
            {serverAddress(row.original)}
          </p>
        </div>
      ),
    },
    {
      id: "foundIn",
      header: "Found in",
      size: 240,
      cell: ({ row }) => (
        <div className="flex min-w-0 items-center gap-2.5">
          <HarnessIcons ids={harnessesOf(row.original.sources)} />
          <span className="truncate">{serverPlaces(row.original)}</span>
        </div>
      ),
    },
    {
      id: "status",
      header: "Status",
      size: 220,
      cell: ({ row }) => serverStatus(row.original, appName),
    },
  ];

  return (
    <>
      <DataTable
        columns={columns}
        data={byOutcome(servers)}
        getRowId={(server) => server.id}
        pagination={allRows(servers.length)}
        hidePaginationWhenSinglePage
        flexibleColumnIds={["server"]}
        columnDropOrder={["foundIn"]}
        onRowClick={(server) => setOpen(server)}
        getRowClassName={(server) =>
          isServerLeftAlone(server) ? "text-muted-foreground" : undefined
        }
        emptyMessage="No MCP servers found"
      />
      <ServerSheet server={open} onClose={() => setOpen(null)} />
    </>
  );
}
