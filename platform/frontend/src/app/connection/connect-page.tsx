"use client";

// The Connect page. One way in: the `archestra` app, which a person installs
// once on their computer. It signs in with one approval and connects the
// agents it finds there by itself, so the page has one action, "Get the app",
// and no per-agent setup.
//
// Top to bottom: the hero with that action (after the app signed in, a line
// that says so), what the organization has ready for the agents, the reader's
// agents (before any: an example of the table), and what the workspace does
// with them.

import { requiredPagePermissionsMap } from "@archestra/shared/access-control";
import { ChartColumn, Settings } from "lucide-react";
import Link from "@/components/link";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { readDocumentBoot } from "@/lib/document-boot";
import { useAppName } from "@/lib/hooks/use-app-name";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { AgentsTable } from "./_parts/agents-table";
import { AppHero } from "./_parts/app-hero";
import { FeatureCards } from "./_parts/feature-cards";
import { ReadyTiles } from "./_parts/ready-tiles";
import { useConnectOverview } from "./_parts/use-connect-overview";

export function ConnectPage() {
  usePageTitle("Connect");
  const appName = useAppName();
  const overview = useConnectOverview();
  // Same access as the Usage page it links to.
  const { data: canSeeStatistics } = useHasPermissions(
    requiredPagePermissionsMap["/usage"] ?? {},
  );

  return (
    <div className="mx-auto w-full max-w-7xl px-6 pt-10 pb-16 text-foreground md:px-10 lg:px-14 lg:pt-12">
      <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <h1 className="font-serif text-4xl leading-[1.05] tracking-tight text-balance md:text-5xl">
          Your <em className="whitespace-nowrap text-primary">cross-AI</em>{" "}
          workspace
        </h1>
        {(overview.canManage || canSeeStatistics) && (
          <div className="flex gap-2">
            {canSeeStatistics && (
              <Button asChild variant="outline" size="sm">
                <Link href="/usage?timeframe=30d&metric=sessions&group=agent&split=person&chart=bars&view=summary&columns=split&sort=total&direction=desc&rows=15">
                  <ChartColumn />
                  Statistics
                </Link>
              </Button>
            )}
            {overview.canManage && (
              <Button asChild variant="outline" size="sm">
                <Link href="/settings/connection">
                  <Settings />
                  Settings
                </Link>
              </Button>
            )}
          </div>
        )}
      </header>

      {overview.loading ? (
        <LoadingState />
      ) : (
        <div className="mt-8 space-y-10">
          <AppHero overview={overview} appName={appName} />
          <ReadyTiles overview={overview} />
          <AgentsTable overview={overview} />
          <FeatureCards
            overview={overview}
            appName={appName}
            dreamerEnabled={readDocumentBoot().env.dreamerEnabled === true}
          />
        </div>
      )}
    </div>
  );
}

function LoadingState() {
  return (
    <output aria-label="Loading" className="mt-8 block space-y-10">
      <Skeleton className="h-72 rounded-2xl" />
      <Skeleton className="h-32 rounded-2xl" />
      <Skeleton className="h-64 rounded-2xl" />
    </output>
  );
}
