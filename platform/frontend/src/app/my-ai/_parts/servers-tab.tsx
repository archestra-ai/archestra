"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { useState } from "react";
import { DataTable } from "@/components/ui/data-table";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { HarnessIcons } from "./harness-icons";
import type { MyAiServer } from "./my-ai.query";
import {
  allRows,
  harnessesOf,
  serverAddress,
  serverPlaces,
} from "./my-ai.utils";
import { ServerSheet } from "./server-sheet";

/** The MCP servers, one row each however many harnesses have it. */
export function ServersTab({ servers }: { servers: MyAiServer[] }) {
  const [open, setOpen] = useState<MyAiServer | null>(null);
  const columns: ColumnDef<MyAiServer>[] = [
    {
      id: "server",
      header: "Server",
      size: 520,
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
      size: 380,
      cell: ({ row }) => (
        <div className="flex min-w-0 items-center gap-2.5">
          <HarnessIcons ids={harnessesOf(row.original.sources)} />
          <span className="truncate">{serverPlaces(row.original)}</span>
        </div>
      ),
    },
  ];

  return (
    <>
      <DataTable
        columns={columns}
        data={servers}
        getRowId={(server) => server.id}
        pagination={allRows(servers.length)}
        hidePaginationWhenSinglePage
        flexibleColumnIds={["server"]}
        columnDropOrder={["foundIn"]}
        onRowClick={(server) => setOpen(server)}
        emptyMessage="No MCP servers found"
      />
      <ServerSheet server={open} onClose={() => setOpen(null)} />
    </>
  );
}
