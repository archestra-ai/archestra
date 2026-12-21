"use client";

// What the Connect page shows: whether this deployment offers the app, the
// agents the app connects, what the organization has ready for them, and what
// the reader has connected.

import { DEFAULT_RESOURCE_ACCESS_RELATIONS } from "@archestra/shared";
import { programAcceptsDeploymentUrl } from "@archestra/shared/connect";
import { defaultConnectGatewayId } from "@archestra/shared/connect-defaults";
import { INSTALLER_CLIENT_IDS } from "@archestra/shared/connection-setup";
import { useMemo, useState } from "react";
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
  useConnectedClientsLastSeen,
  useRefreshConnectedClients,
} from "@/lib/connected-client.query";
import { usePrefetchConnectedDevices } from "@/lib/connected-device.query";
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
import { type GatewayServer, useGatewayServers } from "../use-gateway-servers";

/** How the organization's guardrails treat a checked call. */
export type GuardrailsMode = "enforced" | "observe" | "off";

/** One agent the reader connected, as the page shows it. */
export interface ConnectedAgent extends ConnectedClient {
  client: ConnectClient;
  /**
   * When it was last active; null when not in the last 30 days. Undefined
   * while that is not known: the page shows the agents before it is read.
   */
  lastSeenAt?: string | null;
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
  /** Tools on the gateway agents get; null when the reader can't see it. */
  mcpTools: number | null;
  /** MCP servers on that gateway; null when the reader can't see it. */
  mcpServers: number | null;
  /** Those servers, most tools first. */
  servers: GatewayServer[];
  /** The gateway reaches every server of the organization, new ones too. */
  allServers: boolean;
  /** The plugins the reader's agents can get, when plugins are on. */
  pluginList: { id: string; name: string; description: string | null }[];
  /** Shared skills; null when skills are off. */
  skills: number | null;
  /** Null when the reader can't see the LLM proxy setting. */
  llmProxyOn: boolean | null;
  /** Null when guardrails are unavailable here. */
  guardrails: GuardrailsMode | null;
  /** Plugins the reader's agents can get; null when plugins are off. */
  plugins: number | null;
  /** The app holds a sign-in of the reader's, on some computer. */
  appSignedIn: boolean;
  /** The reader's connected agents, in the order of the app's menu. */
  agents: ConnectedAgent[];
  /** When the agents were last active is still being read. */
  lastSeenLoading: boolean;
  /**
   * Asks again, for a while, whether the app signed in. `soon`: the person
   * just approved its sign-in, so the app connects its agents within
   * seconds: the page asks every second for a short time.
   */
  watchForApp: (options?: { soon?: boolean }) => void;
  canManage: boolean;
}

const NO_SERVERS: GatewayServer[] = [];

/** How often, and how long, the page asks whether the app signed in. */
const WATCH_POLL_MS = 3000;
const WATCH_FOR_MS = 10 * 60_000;
/** After an approval: the app redeems it and connects its agents. */
const SOON_POLL_MS = 1000;
const SOON_FOR_MS = 30_000;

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
  const { gateway, servers, accessAll } = useGatewayServers(gatewayId);

  const skillsOn = org?.connectionSkillsEnabled === true;
  // Only the count is shown.
  const { data: skillPage } = useSkillsPaginated(
    { limit: 1, offset: 0, includeContent: false },
    { enabled: skillsOn && canReadSkills === true, toastOnError: false },
  );

  const { data: guardrails } = useGuardrailsDeployment({ anyMember: true });

  const pluginsOn = org?.connectionPluginsEnabled === true;
  // The plugins the Plugins list shows: the reader's own and those shared
  // with them, as a setup bundles them.
  const { data: plugins } = usePlugins(
    pluginsOn && canUseAnyPlugin(scopedGrants ?? []),
    { access: DEFAULT_RESOURCE_ACCESS_RELATIONS },
  );

  const pluginList = useMemo(
    () =>
      (pluginsOn ? (plugins ?? []) : []).map((plugin) => ({
        id: plugin.id,
        name: plugin.displayName,
        description: plugin.description,
      })),
    [pluginsOn, plugins],
  );

  // After a download the page asks, for a while, whether the app signed in.
  const [watchUntil, setWatchUntil] = useState(0);
  const [soonUntil, setSoonUntil] = useState(0);
  const connected = useConnectedClients({
    refetchInterval: (data) =>
      // After an approval the agents arrive one by one, also once the app
      // is signed in.
      Date.now() < soonUntil
        ? SOON_POLL_MS
        : !data?.appSignedIn && Date.now() < watchUntil
          ? WATCH_POLL_MS
          : false,
  });
  const appSignedIn = connected.data?.appSignedIn === true;
  // The lists below the skeleton show them: read with the page, not after it.
  usePrefetchConnectedDevices();
  const refresh = useRefreshConnectedClients();
  // The tab that approves the app's sign-in tells this one.
  useConnectedSignal(true, refresh);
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

  const listed = useMemo(
    () => connectedAgents(connected.data?.clients),
    [connected.data?.clients],
  );
  // Never part of `loading`: it can take seconds on a long history.
  const lastSeen = useConnectedClientsLastSeen(
    listed.map((agent) => agent.clientId),
  );
  const agents = useMemo(
    () =>
      listed.map((agent) => ({
        ...agent,
        lastSeenAt: lastSeen.data?.[agent.clientId],
      })),
    [listed, lastSeen.data],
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
    servers: gateway ? servers : NO_SERVERS,
    allServers: accessAll,
    pluginList,
    mcpTools: gateway
      ? servers.reduce((total, server) => total + server.toolCount, 0)
      : null,
    skills: skillsOn && skillPage ? skillPage.pagination.total : null,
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
    lastSeenLoading: lastSeen.isFetching,
    watchForApp: (options) => {
      setWatchUntil(Date.now() + WATCH_FOR_MS);
      if (options?.soon) setSoonUntil(Date.now() + SOON_FOR_MS);
    },
    canManage: canManage === true,
  };
}

/**
 * The agents connected now, in the order of the app's menu (the order of
 * the apps it connects); one it does not connect comes last, newest
 * connect first. One the app took off its computer is not connected.
 */
export function connectedAgents(
  clients: ConnectedClient[] | undefined,
): ConnectedAgent[] {
  const place = (id: string) => {
    const at = (INSTALLER_CLIENT_IDS as readonly string[]).indexOf(id);
    return at === -1 ? INSTALLER_CLIENT_IDS.length : at;
  };
  return (clients ?? [])
    .filter((record) => !record.disconnectedAt)
    .map((record) => ({ ...record, client: clientOf(record) }))
    .sort((a, b) => place(a.clientId) - place(b.clientId));
}

/**
 * The Connect app a connected agent is. One no app lists, known only from
 * its gateway sign-in, shows under the name it registered, with an initial
 * for its logo.
 */
export function clientOf(record: ConnectedClient): ConnectClient {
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
