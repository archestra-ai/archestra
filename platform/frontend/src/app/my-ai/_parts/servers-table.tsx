"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { useState } from "react";
import { DataTable } from "@/components/ui/data-table";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useAppName } from "@/lib/hooks/use-app-name";
import { SectionTitle } from "../../connection/_parts/ready-tiles";
import type { MyAiServer } from "./my-ai.query";
import {
  allRows,
  isServerLeftAlone,
  serverFoundIn,
  serverNote,
  serverOutcome,
} from "./my-ai.utils";
import { ServerSheet } from "./server-sheet";

/** The MCP servers, one row each however many harnesses have it. */
export function ServersTable({ servers }: { servers: MyAiServer[] }) {
  const appName = useAppName();
  const [open, setOpen] = useState<MyAiServer | null>(null);
  const columns: ColumnDef<MyAiServer>[] = [
    {
      id: "server",
      header: "Server",
      cell: ({ row }) => (
        <UnstyledButton
          className="font-medium hover:underline"
          onClick={(event) => {
            event.stopPropagation();
            setOpen(row.original);
          }}
        >
          {row.original.name}
        </UnstyledButton>
      ),
    },
    {
      id: "foundIn",
      header: "Found in",
      cell: ({ row }) => serverFoundIn(row.original),
    },
    {
      id: "note",
      header: "Note",
      cell: ({ row }) => (
        <span className="text-muted-foreground">
          {serverNote(row.original, appName)}
        </span>
      ),
    },
  ];

  return (
    <section aria-labelledby="my-ai-servers-title">
      <SectionTitle id="my-ai-servers-title">
        {`MCP servers (${servers.length})`}
      </SectionTitle>
      <div className="mt-3">
        <DataTable
          columns={columns}
          data={servers}
          getRowId={(server) => server.id}
          pagination={allRows(servers.length)}
          hidePaginationWhenSinglePage
          onRowClick={(server) => setOpen(server)}
          getRowClassName={(server) =>
            isServerLeftAlone(server) ? "text-muted-foreground" : undefined
          }
          getRowTooltip={(server) =>
            isServerLeftAlone(server)
              ? serverOutcome(server, appName)
              : undefined
          }
          emptyMessage="No MCP servers found"
        />
      </div>
      <ServerSheet server={open} onClose={() => setOpen(null)} />
    </section>
  );
}
