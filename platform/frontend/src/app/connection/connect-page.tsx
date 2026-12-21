"use client";

// The Connect page. One way in: the `archestra` app, which a person installs
// once on their computer. It signs in with one approval and connects the
// agents it finds there by itself, so the page has one action, "Get the app",
// and no per-agent setup.
//
// Before the app signs in: the card with that action, and what the
// organization has ready for the agents. Once it is signed in: first the
// computers the app is signed in on, each with its Revoke, then the same
// tiles, each with how its part is connected, and the person's agents. A
// tile opens what it holds. The devices end with the row "Connect new
// device": connect this computer, or get the app for it.
//
// The app opens the page with its sign-in request. Such a page is the one
// from before the sign-in until the person approves the request, whatever
// their other computers are signed in to: the card asks for the approval, or
// says why the request cannot be approved, and nothing on the page speaks of
// connected agents. A request that is gone (answered, or past its time) is
// no request: the address loses it, and the page is the usual one.
//
// After the approval the browser goes to the app on the computer, which sends
// it straight back here with how it ended (`?signIn=approved` or `=denied`):
// the page then says the computer is connected while it connects its agents.

import { requiredPagePermissionsMap } from "@archestra/shared/access-control";
import { ChartColumn, Settings } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "@/components/link";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { AgentsTable, lastActiveColumn } from "./_parts/agents-table";
import { AppHero } from "./_parts/app-hero";
import { type Browse, BrowseDialog } from "./_parts/browse-dialog";
import { DevicesTable } from "./_parts/devices-table";
import { NewDeviceRow } from "./_parts/new-device-row";
import { ReadyTiles } from "./_parts/ready-tiles";
import {
  type ApprovedComputer,
  CONNECTION_REQUEST_EXPIRED,
  useSignInRequestProblem,
} from "./_parts/sign-in-approval";
import {
  approvedComputer,
  forgetApprovedComputer,
  rememberApprovedComputer,
  SignedInNotice,
  signInLandingOf,
} from "./_parts/signed-in-landing";
import { useConnectOverview } from "./_parts/use-connect-overview";

export function ConnectPage() {
  usePageTitle("Connect");
  const appName = useAppName();
  const overview = useConnectOverview();
  const searchParams = useSearchParams();
  const signInRequest = searchParams.get("connectRequest");
  // How the app on the computer sent the browser back, read once: the
  // address loses it right away.
  const [landing] = useState(() => signInLandingOf(searchParams.get("signIn")));
  // The computer that just signed in, when the browser came back from it.
  const [landed, setLanded] = useState<ApprovedComputer | null>(() =>
    landing === "approved"
      ? (approvedComputer() ?? { name: null, platform: null })
      : null,
  );
  // Same access as the Usage page it links to.
  const { data: canSeeStatistics } = useHasPermissions(
    requiredPagePermissionsMap["/usage"] ?? {},
  );
  const router = useRouter();
  // The person approved it here: the app on that computer signs in a moment
  // later.
  const [approved, setApproved] = useState<ApprovedComputer | null>(landed);
  const onApproved = (computer: ApprovedComputer) => {
    setApproved(computer);
    // For the page the app sends this tab back to.
    rememberApprovedComputer(computer);
    // The request is answered: the address is the page's own again.
    router.replace("/connection");
  };
  // The approved computer has a row until its app has signed in and it is
  // listed, or for 30 s at most: then the page shows what the server knows.
  useEffect(() => {
    if (!approved) return;
    const timer = setTimeout(() => setApproved(null), CONNECTING_FOR_MS);
    return () => clearTimeout(timer);
  }, [approved]);
  // Back from the app: its agents arrive within seconds, so the page asks
  // for them often for a while. Once per load.
  const watchForApp = useRef(overview.watchForApp);
  watchForApp.current = overview.watchForApp;
  useEffect(() => {
    if (!landing) return;
    forgetApprovedComputer();
    if (landing === "approved") watchForApp.current({ soon: true });
    router.replace("/connection");
  }, [landing, router]);
  const onConnected = useCallback(() => {
    if (overview.appSignedIn) setApproved(null);
  }, [overview.appSignedIn]);
  // A request that is gone leaves the address: the page is the usual one,
  // signed in or not.
  const expired =
    useSignInRequestProblem(signInRequest) === CONNECTION_REQUEST_EXPIRED;
  useEffect(() => {
    if (expired) router.replace("/connection");
  }, [expired, router]);
  const pendingRequest = approved || expired ? null : signInRequest;
  const signedIn =
    !pendingRequest && (overview.appSignedIn || approved !== null);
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

      {/* A sign-in request shows its approval at once: the card needs only
          the request, which loads beside the rest. The page waits for the
          rest only without one. */}
      {overview.loading && !pendingRequest ? (
        <LoadingState />
      ) : signedIn ? (
        <div className="mt-8 space-y-10">
          {landed && (
            <SignedInNotice
              computer={landed}
              appName={appName}
              onDismiss={() => setLanded(null)}
            />
          )}
          {/* The computers first: the app's sign-in on each is what the
              rest of the page comes from. */}
          <DevicesTable
            reserve
            connecting={approved}
            onConnected={onConnected}
            lastColumn={lastActiveColumn(overview.guardrails !== null)}
            newDevice={
              overview.appOffered ? <NewDeviceRow overview={overview} /> : null
            }
          />
          <ReadyTiles
            overview={overview}
            connected
            onBrowse={(tab) => setBrowse({ tab, agent: null })}
          />
          <AgentsTable overview={overview} connecting={approved !== null} />
        </div>
      ) : (
        <div className="mt-8 space-y-10">
          <AppHero
            overview={overview}
            appName={appName}
            signInRequest={pendingRequest}
            denied={landing === "denied"}
            onApproved={onApproved}
          />
          {overview.loading ? (
            <Skeleton className="h-32 rounded-2xl" />
          ) : (
            <ReadyTiles
              overview={overview}
              connected={false}
              onBrowse={(tab) => setBrowse({ tab, agent: null })}
            />
          )}
          {/* A computer from before the app's own sign-in: the reader can
              still revoke it. Never on the page of a sign-in request. */}
          {!pendingRequest && <DevicesTable />}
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

// ===

export const CONNECTING_FOR_MS = 30_000;
