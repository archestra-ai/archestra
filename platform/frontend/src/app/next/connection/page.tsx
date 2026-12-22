"use client";

import { requiredPagePermissionsMap } from "@archestra/shared/access-control";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/kit/button";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { SectionStack } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import Link from "@/components/link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useLocalMode } from "@/lib/local-mode.context";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import {
  type ApprovedComputer,
  CONNECTION_REQUEST_EXPIRED,
  useSignInRequestProblem,
} from "../../connection/_parts/sign-in-approval";
import {
  approvedComputer,
  forgetApprovedComputer,
  rememberApprovedComputer,
  signInLandingOf,
} from "../../connection/_parts/signed-in-landing";
import { useConnectOverview } from "../../connection/_parts/use-connect-overview";
import { CONNECTING_FOR_MS } from "../../connection/connect-page";
import { AgentsSection, LocalAgentsSection } from "./_parts/agents-section";
import { type Browse, BrowseDialog } from "./_parts/browse-dialog";
import { ConnectSetup } from "./_parts/connect-setup";
import { DevicesSection } from "./_parts/devices-section";
import { ReadySection } from "./_parts/ready-section";
import { SignInApprovalSection } from "./_parts/sign-in-approval-section";

/**
 * Connect: the `archestra` app on the reader's computer connects every agent
 * it finds there. Until the app has signed in, the page leads with the two
 * steps that get it there; after, it lists the computers, what the agents
 * get and the agents. The app opens the page with its sign-in request
 * (`?connectRequest=`): the page then asks to approve it first.
 */
export default function NextConnectPage() {
  usePageTitle("Connect");
  // The local app has only this computer's agents to show.
  return useLocalMode() ? <LocalConnectPage /> : <ConnectPage />;
}

const PAGE_PATH = "/next/connection";

/** Same filters as the old page's Statistics button. */
const USAGE_HREF =
  "/usage?timeframe=30d&metric=sessions&group=agent&split=person&chart=bars&view=summary&columns=split&sort=total&direction=desc&rows=15";

function ConnectPage() {
  const overview = useConnectOverview();
  const searchParams = useSearchParams();
  const signInRequest = searchParams.get("connectRequest");
  // After the approval the browser goes to the app on the computer, which
  // sends it straight back with how it ended (`?signIn=approved`): a new
  // load of the page, read once, as the address loses it right away.
  const [landing] = useState(() => signInLandingOf(searchParams.get("signIn")));
  // Same access as the Usage page it links to.
  const { data: canSeeUsage } = useHasPermissions(
    requiredPagePermissionsMap["/usage"] ?? {},
  );
  const router = useRouter();
  // The person approved it here: the app on that computer signs in a moment
  // later.
  const [approved, setApproved] = useState<ApprovedComputer | null>(() =>
    landing === "approved"
      ? (approvedComputer() ?? { name: null, platform: null })
      : null,
  );
  const onApproved = (computer: ApprovedComputer) => {
    setApproved(computer);
    // For the page the app sends this tab back to.
    rememberApprovedComputer(computer);
    router.replace(PAGE_PATH);
  };
  useEffect(() => {
    if (!approved) return;
    const timer = setTimeout(() => setApproved(null), CONNECTING_FOR_MS);
    return () => clearTimeout(timer);
  }, [approved]);
  // Back from the app: its agents arrive one by one within seconds, so the
  // page asks for them often for a while, else it lists only those that
  // arrived before it loaded. Once per load.
  const watchForApp = useRef(overview.watchForApp);
  watchForApp.current = overview.watchForApp;
  useEffect(() => {
    if (!landing) return;
    forgetApprovedComputer();
    if (landing === "approved") watchForApp.current({ soon: true });
    router.replace(PAGE_PATH);
  }, [landing, router]);
  const onConnected = useCallback(() => {
    if (overview.appSignedIn) setApproved(null);
  }, [overview.appSignedIn]);
  // A request that is gone leaves the address.
  const expired =
    useSignInRequestProblem(signInRequest) === CONNECTION_REQUEST_EXPIRED;
  useEffect(() => {
    if (expired) router.replace(PAGE_PATH);
  }, [expired, router]);
  const pendingRequest = approved || expired ? null : signInRequest;
  const signedIn =
    !pendingRequest && (overview.appSignedIn || approved !== null);
  const [browse, setBrowse] = useState<Browse | null>(null);
  const onBrowse = (tab: Browse["tab"]) => setBrowse({ tab, agent: null });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="Connect"
        actions={
          <>
            {canSeeUsage && (
              <Button variant="ghost" size="sm" asChild>
                <Link href={USAGE_HREF}>Usage</Link>
              </Button>
            )}
            {overview.canManage && (
              <Button variant="ghost" size="sm" asChild>
                <Link href="/settings/connection">Settings</Link>
              </Button>
            )}
          </>
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        {overview.loading ? (
          <output aria-label="Loading" className="flex flex-col gap-8">
            <Skeleton className="h-40 w-full" />
            <Skeleton className="h-64 w-full" />
          </output>
        ) : signedIn ? (
          <SectionStack>
            <DevicesSection
              overview={overview}
              connecting={approved}
              onConnected={onConnected}
              reserve
            />
            <AgentsSection overview={overview} connecting={!!approved} />
            <ReadySection overview={overview} connected onBrowse={onBrowse} />
          </SectionStack>
        ) : (
          <SectionStack>
            {pendingRequest ? (
              <SignInApprovalSection
                requestId={pendingRequest}
                onApproved={(computer) => {
                  overview.watchForApp({ soon: true });
                  onApproved(computer);
                }}
              />
            ) : (
              <ConnectSetup overview={overview} />
            )}
            <ReadySection
              overview={overview}
              connected={false}
              onBrowse={onBrowse}
            />
            {/* A computer from before the app's own sign-in: the reader can
                still revoke it. Never on the page of a sign-in request. */}
            {!pendingRequest && <DevicesSection overview={overview} />}
          </SectionStack>
        )}
      </div>
      <BrowseDialog browse={browse} onBrowse={setBrowse} overview={overview} />
    </div>
  );
}

function LocalConnectPage() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title="Connect" />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <LocalAgentsSection />
      </div>
    </div>
  );
}
