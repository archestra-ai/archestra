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
import { PageLayout } from "@/components/page-layout";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { readDocumentBoot } from "@/lib/document-boot";
import { useAppName } from "@/lib/hooks/use-app-name";
import { AgentsTable } from "./_parts/agents-table";
import { AppHero } from "./_parts/app-hero";
import { FeatureCards } from "./_parts/feature-cards";
import { ReadyTiles } from "./_parts/ready-tiles";
import { useConnectOverview } from "./_parts/use-connect-overview";

export function ConnectPage() {
  const appName = useAppName();
  const overview = useConnectOverview();
  // Same access as the Usage page it links to.
  const { data: canSeeStatistics } = useHasPermissions(
    requiredPagePermissionsMap["/usage"] ?? {},
  );

  return (
    <PageLayout
      title="Your cross-AI workspace"
      documentTitle="Connect"
      actionButton={
        (overview.canManage || canSeeStatistics) && (
          <div className="flex items-center gap-2">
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
        )
      }
    >
      {overview.loading ? (
        <LoadingState />
      ) : (
        <div className="space-y-8">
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
    </PageLayout>
  );
}

function LoadingState() {
  return (
    <output aria-label="Loading" className="block space-y-8">
      <Skeleton className="h-56 rounded-xl" />
      <Skeleton className="h-28 rounded-xl" />
      <Skeleton className="h-48 rounded-xl" />
    </output>
  );
}
