"use client";

import type { SupportedProvider } from "@archestra/shared";
import { useState } from "react";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useClientConnection } from "@/lib/client-connection.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { CONNECT_CLIENTS } from "./clients";
import {
  type ConnectionBaseUrl,
  resolveEffectiveId,
  useConnectionBaseUrl,
} from "./connection-flow.utils";
import { ProgramRequestApproval } from "./program-request-approval";
import {
  rowStart,
  rowStartsFrom,
  shownRequestApps,
} from "./program-request.utils";
import { useConnectionGateways } from "./use-connection-gateways";

/**
 * The approval page for a request that the `archestra` program made: the
 * apps the request names, one row each, each starting from that app's
 * earlier setup or the Connect page defaults. Each row keeps its own gateway
 * and provider picks.
 */
export function ProgramRequestFlow({
  requestId,
  isRevalidating = false,
  defaultMcpGatewayId,
  llmProxyId,
  adminDefaultMcpGatewayId,
  shownProviders,
  connectionBaseUrls,
  skillsEnabled,
  llmProxyEnabled,
  pluginsEnabled,
}: {
  requestId: string;
  /** Pause setup actions during a fresh settings read. */
  isRevalidating?: boolean;
  defaultMcpGatewayId?: string;
  /** The organization's single LLM Proxy; undefined while loading. */
  llmProxyId?: string;
  adminDefaultMcpGatewayId?: string | null;
  /** When null/undefined: all providers. Otherwise: only these. */
  shownProviders?: readonly SupportedProvider[] | null;
  connectionBaseUrls?: readonly ConnectionBaseUrl[] | null;
  skillsEnabled: boolean;
  llmProxyEnabled: boolean;
  pluginsEnabled: boolean;
}) {
  const appName = useAppName();
  const request = useClientConnection(requestId);
  const apps = shownRequestApps(request.data?.clients ?? []);
  const { data: canReadLlmProxy } = useHasPermissions({ llmProxy: ["read"] });
  // A row's own picks, by app; without one the row keeps where it started.
  const [gatewayPicks, setGatewayPicks] = useState<
    Partial<Record<string, string>>
  >({});
  const [providerPicks, setProviderPicks] = useState<
    Partial<Record<string, SupportedProvider>>
  >({});
  const gateways = useConnectionGateways({
    referenceIds: [
      ...Object.values(gatewayPicks),
      ...apps.map((app) => app.previous?.mcpGatewayId),
      ...apps.map((app) => app.fromPage?.gateway),
      adminDefaultMcpGatewayId,
      defaultMcpGatewayId,
    ],
    // A new pick keeps the gateways already named while it loads.
    keepPreviousReferences: true,
  });
  // The gateway lists settle once: an earlier setup's gateway is then known,
  // or gone. A row waits for that before it makes its setup, and later
  // lookups (another row's pick) never hold it back again.
  const [gatewaysSettled, setGatewaysSettled] = useState(false);
  const settledNow =
    !!request.data && !gateways.loading && !gateways.referencesLoading;
  if (settledNow && !gatewaysSettled) setGatewaysSettled(true);
  const waitingForGateways = !gatewaysSettled && !settledNow;
  const baseUrl = useConnectionBaseUrl(connectionBaseUrls);
  const deviceName = request.data?.deviceName ?? null;

  return (
    <section inert={isRevalidating} className="mb-6 max-w-2xl">
      <div className="overflow-hidden rounded-xl border bg-card">
        <ProgramRequestApproval
          requestId={requestId}
          rowFor={(app) => {
            const client = CONNECT_CLIENTS.find((c) => c.id === app.clientId);
            if (!client)
              return {
                panel: null,
                unavailable: `This page cannot set up ${app.clientId}. Deny the request.`,
              };
            const start = rowStart(app);
            const picked = gatewayPicks[app.clientId] ?? null;
            // The gateway the Connect page named, else the earlier setup's,
            // while the person can still use it.
            const earlierGateway =
              start.gatewayId &&
              gateways.gateways.some((g) => g.id === start.gatewayId)
                ? start.gatewayId
                : null;
            const earlierGatewayPending =
              !picked && !!start.gatewayId && waitingForGateways;
            return {
              waiting: earlierGatewayPending,
              startsFrom: rowStartsFrom({
                app,
                label: client.label,
                deviceName,
                appName,
              }),
              panel: {
                client,
                exclude: start.exclude,
                pluginSlugs: start.pluginSlugs ?? undefined,
                preset: start.preset,
                mcpGateways: gateways.canRead ? gateways.gateways : null,
                mcpGatewaysLoading: gateways.loading,
                mcpGatewayId: resolveEffectiveId({
                  selected: picked ?? earlierGateway,
                  fromUrl: null,
                  adminDefault: adminDefaultMcpGatewayId,
                  systemDefault: defaultMcpGatewayId,
                  firstAvailable: gateways.gateways[0]?.id,
                  skipAdminDefault: false,
                }),
                onMcpGatewaySelect: (id) =>
                  setGatewayPicks((current) => ({
                    ...current,
                    [app.clientId]: id,
                  })),
                llmProxyId:
                  llmProxyEnabled && canReadLlmProxy
                    ? (llmProxyId ?? null)
                    : null,
                shownProviders,
                urlProvider: providerPicks[app.clientId] ?? start.provider,
                onProviderSelect: (provider) =>
                  setProviderPicks((current) => ({
                    ...current,
                    [app.clientId]: provider,
                  })),
                baseUrl,
                skillsEnabled,
                pluginsEnabled,
              },
            };
          }}
        />
      </div>
    </section>
  );
}
