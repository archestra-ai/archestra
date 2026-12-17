"use client";

// The Connect page. One way in: the `archestra` app, which a person installs
// once on their computer. It signs in with one approval and connects the
// agents it finds there by itself, so the page has one action, "Get the app",
// and no per-agent setup.
//
// Before the app signs in: the card with that action (the approval of the
// app's sign-in when the app opened the page for it), and what the
// organization has ready for the agents. Once it is signed in: the same
// tiles, each with how its part is connected, and the person's agents. A
// tile opens what it holds.

import { requiredPagePermissionsMap } from "@archestra/shared/access-control";
import { ChartColumn, Settings } from "lucide-react";
import { useState } from "react";
import Link from "@/components/link";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useSearchParams } from "@/lib/navigation";
import { AgentsTable } from "./_parts/agents-table";
import { AppHero } from "./_parts/app-hero";
import { type Browse, BrowseDialog } from "./_parts/browse-dialog";
import { ReadyTiles } from "./_parts/ready-tiles";
import { useConnectOverview } from "./_parts/use-connect-overview";

export function ConnectPage() {
  usePageTitle("Connect");
  const appName = useAppName();
  const overview = useConnectOverview();
  // The app opens the page with its sign-in request: the main card asks to
  // approve it.
  const signInRequest = useSearchParams().get("connectRequest");
  // Same access as the Usage page it links to.
  const { data: canSeeStatistics } = useHasPermissions(
    requiredPagePermissionsMap["/usage"] ?? {},
  );
  // The person approved it here: the app signs in a moment later.
  const [approved, setApproved] = useState(false);
  const signedIn = overview.appSignedIn || approved;
  // A request waits for its answer, whatever else is signed in.
  const pendingRequest = approved ? null : signInRequest;
  // What the reader opened from a tile or from an agent.
  const [browse, setBrowse] = useState<Browse | null>(null);

  return (
    <div className="mx-auto w-full max-w-7xl px-6 pt-10 pb-16 text-foreground md:px-10 lg:px-14 lg:pt-12">
      <header className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <h1 className="text-2xl font-semibold tracking-tight text-balance md:text-3xl">
          Your cross-AI workspace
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
      ) : signedIn ? (
        // The app is signed in: what the agents get, with how each part is
        // connected, then the agents. A request of another computer's app
        // is answered above them.
        <div className="mt-8 space-y-10">
          {pendingRequest && (
            <AppHero
              overview={overview}
              appName={appName}
              signInRequest={pendingRequest}
              onApproved={() => setApproved(true)}
            />
          )}
          <ReadyTiles
            overview={overview}
            connected
            onBrowse={(tab) => setBrowse({ tab, agent: null })}
          />
          <AgentsTable overview={overview} onBrowse={setBrowse} />
        </div>
      ) : (
        <div className="mt-8 space-y-10">
          <AppHero
            overview={overview}
            appName={appName}
            signInRequest={pendingRequest}
            onApproved={() => setApproved(true)}
          />
          <ReadyTiles
            overview={overview}
            connected={false}
            onBrowse={(tab) => setBrowse({ tab, agent: null })}
          />
        </div>
      )}
      <BrowseDialog browse={browse} onBrowse={setBrowse} overview={overview} />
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
