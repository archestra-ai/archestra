"use client";

import { useEffect } from "react";
import { LoadingState } from "@/components/loading";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { useDefaultMcpGateway } from "@/lib/agent.query";
import { useClientConnection } from "@/lib/client-connection.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useLlmProxy } from "@/lib/llm-proxy.query";
import { useSearchParams } from "@/lib/navigation";
import { organizationKeys, useOrganization } from "@/lib/organization.query";
import { useDocumentSeedFresh } from "@/lib/shell-deferral";
import { CONNECT_CLIENTS } from "./clients";
import { ConnectionFlow } from "./connection-flow";
import { getConnectableProviders } from "./connection-flow.utils";
import { ProgramRequestFlow } from "./program-request-flow";
import { shownRequestApps } from "./program-request.utils";
import { SignInApproval } from "./sign-in-approval";

export function ConnectionConsent() {
  const appName = useAppName();
  const searchParams = useSearchParams();
  const urlClientId = searchParams.get("clientId");
  const connectRequest = searchParams.get("connectRequest");
  // A request of the `archestra` program names its apps itself; its link
  // carries no app. Until the request says which kind it is, a link without
  // an app is taken for one.
  const request = useClientConnection(connectRequest ?? "");
  const programRequest =
    !!connectRequest &&
    (request.data ? request.data.kind === "batch" : !urlClientId);
  const programApps = programRequest
    ? shownRequestApps(request.data?.clients ?? []).flatMap((app) => {
        const client = CONNECT_CLIENTS.find((c) => c.id === app.clientId);
        return client ? [client] : [];
      })
    : [];
  const requestedClient = programRequest
    ? programApps.length === 1
      ? programApps[0]
      : undefined
    : CONNECT_CLIENTS.find((client) => client.id === urlClientId);
  const appsLabel =
    requestedClient?.label ??
    (programApps.length > 1 ? "your apps" : "your app");
  // `archestra login`: the page approves the program's sign-in alone.
  const signIn = programRequest && request.data?.signIn === true;
  const approvalDocumentTitle = signIn
    ? `Sign in to ${appName}`
    : `Connect ${appsLabel}`;
  usePageTitle(approvalDocumentTitle);
  const { data: defaultMcpGateway } = useDefaultMcpGateway();
  const organizationQuery = useOrganization(true, { fresh: true });
  // A server-seeded document carries the settings the server read for this
  // request: that is the authoritative read, so the flow renders at once.
  const seededFresh = useDocumentSeedFresh(organizationKeys.details());
  const settingsRead = organizationQuery.isFetchedAfterMount || seededFresh;
  const { refetch: refetchOrganization } = organizationQuery;
  useEffect(() => {
    // A second browser tab can change these settings without updating this
    // tab's query cache. visibilitychange is the reliable notification when
    // returning here after that tab, including embedded browser contexts.
    const refreshConnectionSettings = () => {
      if (document.visibilityState !== "visible") return;
      void refetchOrganization();
    };
    document.addEventListener("visibilitychange", refreshConnectionSettings);
    return () =>
      document.removeEventListener(
        "visibilitychange",
        refreshConnectionSettings,
      );
  }, [refetchOrganization]);
  // Wait for an authoritative read before mounting the flow. On later reads,
  // retain its inputs and selections but pause actions until revalidated;
  // treating a pending read as disabled would generate a partial setup.
  const organization =
    settingsRead && !organizationQuery.isError
      ? organizationQuery.data
      : undefined;
  // Fail closed until the org read confirms the Connect affordances. Missing
  // or failed reads keep skills/proxy off rather than flashing them against
  // an admin's disable setting.
  const skillsEnabled = organization?.connectionSkillsEnabled === true;
  const llmProxyEnabled = organization?.connectionLlmProxyEnabled === true;
  const pluginsEnabled = organization?.connectionPluginsEnabled === true;
  const { data: llmProxy } = useLlmProxy({ enabled: llmProxyEnabled });

  const adminDefaultMcpGatewayId =
    organization?.connectionDefaultMcpGatewayId ?? null;
  const adminDefaultClientId = organization?.connectionDefaultClientId ?? null;

  return (
    <PageLayout
      title={
        <span className="text-lg sm:text-2xl">
          {signIn
            ? approvalDocumentTitle
            : `Connect ${appsLabel} to ${appName}`}
        </span>
      }
      documentTitle={approvalDocumentTitle}
      maxWidth="wizard"
      contentOverflowX="clip"
    >
      {(organizationQuery.isFetching && !organization) || !settingsRead ? (
        <LoadingState label="Checking connection settings" />
      ) : organizationQuery.isError ? (
        <QueryLoadError
          title="Could not load connection settings"
          error={organizationQuery.error}
          onRetry={() => void organizationQuery.refetch()}
        />
      ) : null}
      {connectRequest && signIn && (
        <section className="mb-6 max-w-2xl">
          <div className="overflow-hidden rounded-xl border bg-card">
            <SignInApproval requestId={connectRequest} />
          </div>
        </section>
      )}
      {organization && connectRequest && programRequest && !signIn && (
        <div aria-busy={organizationQuery.isFetching}>
          <ProgramRequestFlow
            requestId={connectRequest}
            isRevalidating={organizationQuery.isFetching}
            defaultMcpGatewayId={defaultMcpGateway?.id}
            llmProxyId={llmProxyEnabled ? llmProxy?.id : undefined}
            adminDefaultMcpGatewayId={adminDefaultMcpGatewayId}
            shownProviders={getConnectableProviders(organization)}
            connectionBaseUrls={organization.connectionBaseUrls ?? null}
            skillsEnabled={skillsEnabled}
            llmProxyEnabled={llmProxyEnabled}
            pluginsEnabled={pluginsEnabled}
          />
        </div>
      )}
      {organization && !programRequest && (
        <div aria-busy={organizationQuery.isFetching}>
          <ConnectionFlow
            isRevalidating={organizationQuery.isFetching}
            defaultMcpGatewayId={defaultMcpGateway?.id}
            llmProxyId={llmProxyEnabled ? llmProxy?.id : undefined}
            adminDefaultMcpGatewayId={adminDefaultMcpGatewayId}
            adminDefaultClientId={adminDefaultClientId}
            shownClientIds={organization.connectionShownClientIds ?? null}
            shownProviders={getConnectableProviders(organization)}
            connectionBaseUrls={organization.connectionBaseUrls ?? null}
            skillsEnabled={skillsEnabled}
            llmProxyEnabled={llmProxyEnabled}
            pluginsEnabled={pluginsEnabled}
          />
        </div>
      )}
    </PageLayout>
  );
}
