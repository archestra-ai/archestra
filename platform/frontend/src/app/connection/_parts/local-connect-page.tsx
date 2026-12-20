"use client";

import { useMemo } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { useConnectedClients } from "@/lib/connected-client.query";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { AgentsTable } from "./agents-table";
import { clientOf } from "./use-connect-overview";

/**
 * The Connect page of the local app: the agents this computer connected,
 * which the `archestra` program lists from its own records. The sections of
 * the app's page that need the organization (the download, the computers,
 * what is ready for the agents) have no route on this computer, so they are
 * not here.
 */
export function LocalConnectPage() {
  usePageTitle("Connect");
  const connected = useConnectedClients();
  const agents = useMemo(
    () =>
      (connected.data?.clients ?? [])
        .filter((record) => !record.disconnectedAt)
        .map((record) => ({ ...record, client: clientOf(record) })),
    [connected.data?.clients],
  );
  return (
    <div className="mx-auto w-full max-w-7xl px-6 pt-10 pb-16 text-foreground md:px-10 lg:px-14 lg:pt-12">
      <h1 className="text-2xl font-semibold tracking-tight text-balance md:text-3xl">
        Your cross-AI workspace
      </h1>
      <div className="mt-8">
        {connected.isPending ? (
          <output aria-label="Loading" className="block">
            <Skeleton className="h-64 rounded-2xl" />
          </output>
        ) : (
          <AgentsTable
            overview={{ agents, guardrails: null }}
            lastActive={false}
            online={false}
          />
        )}
      </div>
    </div>
  );
}
