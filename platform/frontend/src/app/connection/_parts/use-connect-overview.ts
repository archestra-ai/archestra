"use client";

// What the Connect page shows: whether this deployment offers the app, the
// agents the app connects, what the organization has ready for them, and what
// the reader has connected.

import { DEFAULT_RESOURCE_ACCESS_RELATIONS } from "@archestra/shared";
import { programAcceptsDeploymentUrl } from "@archestra/shared/connect";
import { defaultConnectGatewayId } from "@archestra/shared/connect-defaults";
import { useEffect, useMemo, useState } from "react";
import { useDefaultMcpGateway } from "@/lib/agent.query";
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import {
  type ConnectManifest,
  useConnectManifest,
} from "@/lib/connect-program.query";
import { useConnectedSignal } from "@/lib/connect-signal";
import {
  type ConnectedClient,
  useConnectedClients,
  useRefreshConnectedClients,
} from "@/lib/connected-client.query";
import { useGuardrailsDeployment } from "@/lib/guardrails-deployment.query";
import { useOrganization } from "@/lib/organization.query";
import { canUseAnyPlugin } from "@/lib/plugins/plugin-eligibility";
import { usePlugins } from "@/lib/plugins/plugin.query";
import { useSkillsPaginated } from "@/lib/skills/skill.query";
import {
  CONNECT_CLIENTS,
  type ConnectClient,
  visibleClients,
} from "../clients";
import { detectPlatform } from "../platform.utils";
import { useGatewayServers } from "../use-gateway-servers";

/** How the organization's guardrails treat a checked call. */
export type GuardrailsMode = "enforced" | "observe" | "off";

/** One agent the reader connected, as the page shows it. */
export interface ConnectedAgent extends ConnectedClient {
  client: ConnectClient;
}

export interface ConnectOverview {
  loading: boolean;
  /**
   * This deployment offers the app here: its beta flag is on, the
   * organization kept the app on, it serves the program, and the program
   * accepts this address.
   */
  appOffered: boolean;
  manifest: ConnectManifest | null;
  /** The agents the app connects, the organization's order first. */
  apps: ConnectClient[];
  /** MCP servers on the gateway agents get; null when the reader can't see it. */
  mcpServers: number | null;
  /** Shared skills, with the most used first; null when skills are off. */
  skills: { total: number; top: string[] } | null;
  /** Null when the reader can't see the LLM proxy setting. */
  llmProxyOn: boolean | null;
  /** Null when guardrails are unavailable here. */
  guardrails: GuardrailsMode | null;
  /** Plugins the reader's agents can get; null when plugins are off. */
  plugins: number | null;
  /** The app holds a sign-in of the reader's, on some computer. */
  appSignedIn: boolean;
  /** The reader's connected agents, newest connect first. */
  agents: ConnectedAgent[];
  /** Asks again, for a while, whether the app signed in. */
  watchForApp: () => void;
  /** The page is waiting for the app to sign in. */
  watching: boolean;
  canManage: boolean;
}

/** How often, and how long, the page asks whether the app signed in. */
const WATCH_POLL_MS = 3000;
const WATCH_FOR_MS = 10 * 60_000;

export function useConnectOverview(): ConnectOverview {
  // A fresh read: these settings decide what the app sets up.
  const orgQuery = useOrganization(true, { fresh: true });
  const org = orgQuery.data;
  const manifestQuery = useConnectManifest({ platform: detectPlatform() });
  const manifest = manifestQuery.data ?? null;

  const { data: canReadGateways } = useHasPermissions({
    mcpGateway: ["read"],
  });
  const { data: canReadLlmProxy } = useHasPermissions({ llmProxy: ["read"] });
  const { data: canReadSkills } = useHasPermissions({ skill: ["read"] });
  const { data: canManage } = useHasPermissions({
    organizationSettings: ["read"],
  });
  const { data: scopedGrants } = useScopedCapabilities();

  const { data: defaultGateway } = useDefaultMcpGateway();
  const gatewayId =
    canReadGateways === true
      ? (defaultConnectGatewayId({
          adminDefaultId: org?.connectionDefaultMcpGatewayId,
          memberDefaultId: defaultGateway?.id,
        }) ?? undefined)
      : undefined;
  const { gateway, servers } = useGatewayServers(gatewayId);

  const skillsOn = org?.connectionSkillsEnabled === true;
  const { data: skillPage } = useSkillsPaginated(
    { limit: 10, offset: 0, includeContent: false },
    { enabled: skillsOn && canReadSkills === true, toastOnError: false },
  );
  const topSkills = useMemo(
    () =>
      [...(skillPage?.data ?? [])]
        .sort((a, b) => b.usageCount - a.usageCount)
        .slice(0, 3)
        .map((skill) => skill.name),
    [skillPage?.data],
  );

  const { data: guardrails } = useGuardrailsDeployment({ anyMember: true });

  const pluginsOn = org?.connectionPluginsEnabled === true;
  // The plugins the Plugins list shows: the reader's own and those shared
  // with them, as a setup bundles them.
  const { data: plugins } = usePlugins(
    pluginsOn && canUseAnyPlugin(scopedGrants ?? []),
    { access: DEFAULT_RESOURCE_ACCESS_RELATIONS },
  );

  // After a download the page asks, for a while, whether the app signed in.
  const [watchUntil, setWatchUntil] = useState(0);
  const connected = useConnectedClients({
    refetchInterval: (data) =>
      !data?.appSignedIn && Date.now() < watchUntil ? WATCH_POLL_MS : false,
  });
  const appSignedIn = connected.data?.appSignedIn === true;
  const refresh = useRefreshConnectedClients();
  // The tab that approves the app's sign-in tells this one.
  useConnectedSignal(true, refresh);
  // The wait ends with the sign-in, or by itself.
  const [watching, setWatching] = useState(false);
  useEffect(() => {
    if (appSignedIn || watchUntil === 0) return setWatching(false);
    setWatching(true);
    const timer = window.setTimeout(
      () => setWatching(false),
      Math.max(0, watchUntil - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [appSignedIn, watchUntil]);

  const apps = useMemo(() => {
    const offered = manifest
      ? new Set(
          manifest.apps
            .filter((app) => app.enabled && app.hasPlan)
            .map((app) => app.id as string),
        )
      : null;
    return visibleClients(
      org?.connectionShownClientIds,
      org?.connectionClientOrder,
    ).filter((client) => offered?.has(client.id) ?? false);
  }, [manifest, org?.connectionShownClientIds, org?.connectionClientOrder]);

  const agents = useMemo(
    () =>
      (connected.data?.clients ?? [])
        // One the app took off its computer is not connected.
        .filter((record) => !record.disconnectedAt)
        .map((record) => ({ ...record, client: clientOf(record) })),
    [connected.data?.clients],
  );

  return {
    loading:
      orgQuery.isPending || manifestQuery.isPending || connected.isPending,
    appOffered:
      manifest?.programVersion != null &&
      programAcceptsDeploymentUrl(window.location.origin),
    manifest,
    apps,
    mcpServers: gateway ? servers.length : null,
    skills:
      skillsOn && skillPage
        ? { total: skillPage.pagination.total, top: topSkills }
        : null,
    llmProxyOn:
      canReadLlmProxy === true && org
        ? org.connectionLlmProxyEnabled === true
        : null,
    guardrails: !guardrails?.featureEnabled
      ? null
      : !guardrails.active
        ? "off"
        : guardrails.mode === "observe"
          ? "observe"
          : "enforced",
    plugins: pluginsOn && plugins ? plugins.length : null,
    appSignedIn,
    agents,
    watchForApp: () => setWatchUntil(Date.now() + WATCH_FOR_MS),
    watching,
    canManage: canManage === true,
  };
}

/**
 * The Connect app a connected agent is. One no app lists, known only from
 * its gateway sign-in, shows under the name it registered, with an initial
 * for its logo.
 */
function clientOf(record: ConnectedClient): ConnectClient {
  const listed = CONNECT_CLIENTS.find((c) => c.id === record.clientId);
  if (listed) return listed;
  return {
    ...GENERIC_CLIENT,
    id: record.clientId,
    label: record.name,
    iconOverride: {
      ...GENERIC_CLIENT.iconOverride,
      glyph: record.name.trim().charAt(0).toUpperCase() || "?",
    },
  };
}

const GENERIC_CLIENT = (() => {
  const generic = CONNECT_CLIENTS.find((c) => c.id === "generic");
  if (!generic?.iconOverride) throw new Error("Generic client is missing");
  return { ...generic, iconOverride: generic.iconOverride };
})();
