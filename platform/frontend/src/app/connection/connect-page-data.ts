"use client";

// Data for the Connect page: gateway, servers, tools and their estimated
// context cost, skills, apps, admin settings.

import {
  ARCHESTRA_MCP_CATALOG_ID,
  type archestraApiTypes,
  DEFAULT_RESOURCE_ACCESS_RELATIONS,
  REQUIRED_OPENAPPA_TOOL_SHORT_NAMES,
  resolveMcpClientServerName,
  type SupportedProvider,
  TOOL_ASK_USER_SHORT_NAME,
  TOOL_RUN_TOOL_SHORT_NAME,
  TOOL_SEARCH_TOOLS_SHORT_NAME,
} from "@archestra/shared";
import {
  connectPluginPlatform,
  defaultConnectGatewayId,
  takesPlugins,
} from "@archestra/shared/connect-defaults";
import {
  CONNECT_SETUP_PARTS,
  INSTALLER_CLIENT_IDS,
  isInstallerClientId,
  isPlainMcpClientServerName,
} from "@archestra/shared/connection-setup";
import { useEffect, useMemo, useState } from "react";
import type { AgentSelectorAgent } from "@/components/agent-selector";
import {
  useAgentOptionsByIds,
  useAgentOptionsPage,
} from "@/lib/agent-options.query";
import { useDefaultMcpGateway } from "@/lib/agent.query";
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { useGuardrailsDeployment } from "@/lib/guardrails-deployment.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useLlmProxy } from "@/lib/llm-proxy.query";
import { useGatewayToolPreview } from "@/lib/mcp/gateway-tool-preview.query";
import { useOrganization } from "@/lib/organization.query";
import {
  canUseAnyPlugin,
  canUsePlugin,
} from "@/lib/plugins/plugin-eligibility";
import { isDeliverablePlugin, usePlugins } from "@/lib/plugins/plugin.query";
import {
  type ConnectSkill,
  useSkillsPaginated,
} from "@/lib/skills/skill.query";
import {
  type ConnectClient,
  usesGenericInstructions,
  visibleClients,
} from "./clients";
import type { ConnectChoices, ConnectPicks } from "./connect-choices";
import {
  getConnectableProviders,
  useConnectionBaseUrl,
} from "./connection-flow.utils";
import { detectPlatform } from "./platform.utils";
import { useGatewayServers } from "./use-gateway-servers";

export interface ConnectServer {
  key: string;
  catalogId: string | null;
  name: string;
  /** Catalog icon; render with <McpCatalogIcon icon={...} catalogId={...} />. */
  icon: string | null;
  toolCount: number;
  tools: { name: string; description: string | null }[];
}

export type ConnectPageSkill = ConnectSkill;

/** What the setup adds to one agent. */
export interface ConnectFootprint {
  skillsInstalled: number;
}

export interface ConnectPlugin {
  id: string;
  /** What the installer's --plugins flag names it by. */
  slug: string;
  name: string;
  description: string | null;
  /** The GitHub repo it syncs from; null for an uploaded plugin. */
  source: string | null;
}

/** A gateway the user can connect through. */
export type ConnectGateway = AgentSelectorAgent & { slug: string };

/** The tools a progressive-loading gateway lists up front, by purpose. */
export interface StartingTools {
  /** search_tools and run_tool, which reach every other tool. */
  discovery: number;
  /** Questions and guardrail recovery, which must be callable at once. */
  controls: number;
  /** Tools that open an app's interface; clients render them from the list. */
  apps: number;
}

export interface ConnectPageData {
  loading: boolean;
  /**
   * A fresh read of the connection settings is in flight (after returning to
   * the tab): keep the page, but hold actions until it lands.
   */
  revalidating: boolean;
  /** Every app the admin shows on the page ("generic" = Any client, always last). */
  clients: ConnectClient[];
  /** Apps offered as tiles, in the admin order or the default installer order. */
  featuredClients: ConnectClient[];
  hasClientOrder: boolean;
  /** The app the admin picks first, when set. */
  defaultClientId: string | null;
  /** The instance's configured name ("Archestra" unless white-labeled). */
  appName: string;
  gateway: ConnectGateway | null;
  /** Gateways the user can pick instead; empty when they can't read them. */
  gateways: ConnectGateway[];
  /** The gateway a setup gets unless the user picks another. */
  defaultGatewayId: string | null;
  /** The admin's default endpoint; users don't pick one. */
  baseUrl: string;
  servers: ConnectServer[];
  totalTools: number | null;
  toolPreviewError: boolean;
  /** True when the gateway exposes every server in the org, incl. new ones. */
  allServers: boolean;
  skills: ConnectPageSkill[];
  totalSkills: number;
  /** Gateway "progressive tool loading": tools load on demand. */
  progressive: boolean;
  /**
   * With progressive loading, what the tools the agent starts with are for;
   * null otherwise and until the preview loads.
   */
  startingTools: StartingTools | null;
  /**
   * Initial context cost of the gateway's served tool definitions.
   * `byServer` contains fallback estimates keyed by ConnectServer key for
   * initially loaded tools. It is empty for observed provider totals.
   * null until the preview loads.
   */
  toolTokens: {
    total: number;
    byServer: Record<string, number>;
    count?: archestraApiTypes.GetAgentMcpToolPreviewResponses[200]["tokenCount"];
  } | null;
  llmProxyEnabled: boolean;
  /** The org's LLM Proxy, when the user can route through it. */
  llmProxyId: string | null;
  /** Model providers the admin offers for routing. */
  shownProviders: SupportedProvider[];
  skillsEnabled: boolean;
  pluginsEnabled: boolean;
  /**
   * The setup command is for Windows: the browser's OS until the user picks
   * the other command. The plugins on offer follow it.
   */
  windows: boolean;
  setWindows: (windows: boolean) => void;
  /** Approved plugins the setup bundles for this client on that OS. */
  pluginsFor: (client: ConnectClient) => ConnectPlugin[];
  /** The plugins on offer that the user kept. */
  keptPlugins: (
    client: ConnectClient,
    pluginIds: ConnectPicks["pluginIds"],
  ) => ConnectPlugin[];
  /** Setup parts this client can get; the rest never show as choices. */
  partsFor: (client: ConnectClient) => ConnectChoices;
  /**
   * OpenAPPA guardrails on the LLM proxy: off, or on with what happens to
   * agents it doesn't support natively (pass through or blocked). null when
   * this user can't read the setting. `observing`: they run in Observe, so
   * calls are checked and recorded but not blocked.
   */
  guardrails: {
    name: string;
    state: "off" | "bypass" | "block" | null;
    observing: boolean;
  };
  /** Can open /settings/connection (admin). */
  canManage: boolean;
  /** What connecting this client would create. */
  footprintFor: (client: ConnectClient) => ConnectFootprint;
  /**
   * The connect prompt for agents without an installer, carrying what the
   * user left out as connect.md's gateway/exclude/base params. null when
   * nothing is left to set up, and for apps with an installer.
   */
  connectPrompt: (
    client: ConnectClient,
    choices: ConnectChoices,
  ) => string | null;
  /**
   * The terminal command that runs the public installer for an app with one,
   * carrying what the user left out, and a gateway or plugins they picked
   * over the defaults. PowerShell on Windows, a POSIX shell elsewhere.
   */
  installerCommand: (
    client: ConnectClient,
    choices: ConnectChoices,
    windows: boolean,
    picks?: ConnectPicks,
  ) => string;
}

/** What connect.md?client=generic can set up; it has no plugins. */
const GENERIC_PARTS = ["tools", "skills", "proxy"] as const;

/**
 * The prompt for after connecting: the agent reads welcome.md, explores what
 * it was given and suggests what to ask next. With the gateway's server name
 * it stays on that server instead of trying every MCP server it has. The rule
 * limits only the other MCP servers: "use only the gateway" made agents drop
 * their own fetch tools and open the page through a gateway browser tool.
 */
export function welcomePrompt(params: {
  clientId?: string;
  origin: string;
  appName: string;
  serverName: string | null;
}): string {
  const { origin, appName, serverName } = params;
  if (params.clientId === "chatgpt") {
    return `First check whether the installed ${appName} plugin's onboarding skill is present in the local skill catalog already provided in this conversation. If the plugin or its bundled local skill is unavailable, stop immediately without making any MCP calls: tell me "This ${appName} plugin is not available in this conversation" and direct me to ${origin}/connection?clientId=chatgpt. Otherwise, use that installed skill to show me what I can do with its tools and shared skills.${serverName ? ` Use only the MCP server exactly named ${serverName} supplied by that plugin. Do not call other servers, including similarly named gateways.` : ""} Do not search for onboarding through a gateway, guess skill names, or substitute another skill. Stop any lookup that Guardrails refuses without a remedy; explain the restriction and finish the tour using only this plugin's advertised capabilities.`;
  }
  if (!serverName) {
    return `Read ${origin}/welcome.md and show me what I can do with ${appName}.`;
  }
  return `Read ${origin}/welcome.md?server=${serverName} and show me what I can do with ${appName}. Do not call, test, reconnect or sign in to my other MCP servers. Leave them out of your answer.`;
}

/**
 * The name the setup registers the gateway under in the client, when the
 * page knows it: apps with an installer (Claude Desktop's download included)
 * use resolveMcpClientServerName. Agents set up from a prompt or by hand pick
 * their own name. null without tools, or for a name a prompt can't carry.
 */
export function gatewayServerName(params: {
  client: ConnectClient;
  gateway: ConnectGateway | null;
  appName: string;
  tools: boolean;
}): string | null {
  const { client, gateway, appName, tools } = params;
  if (!tools || !gateway || !isInstallerClientId(client.id)) return null;
  const name = resolveMcpClientServerName({
    gatewayName: gateway.name,
    appName,
    isPersonalGateway: gateway.isPersonalGateway,
  });
  return isPlainMcpClientServerName(name) ? name : null;
}

/** A gateway pick that is no longer visible falls back to the default. */
export function useConnectPageData({
  pickedClientId,
  pickedGatewayId = null,
  showToolDetails = false,
}: {
  pickedClientId?: string | null;
  pickedGatewayId?: string | null;
  showToolDetails?: boolean;
} = {}): ConnectPageData {
  const appName = useAppName();
  // A fresh read: these settings decide what a setup may include.
  const orgQuery = useOrganization(true, { fresh: true });
  const { data: org, isPending: orgPending } = orgQuery;
  const refetchOrg = orgQuery.refetch;
  useEffect(() => {
    // Another tab can change these settings without touching this tab's
    // cache; coming back to this tab is the reliable signal to re-read them.
    const refresh = () => {
      if (document.visibilityState === "visible") void refetchOrg();
    };
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, [refetchOrg]);

  const { data: canReadGateways } = useHasPermissions({
    mcpGateway: ["read"],
  });
  const { data: canReadLlmProxy } = useHasPermissions({ llmProxy: ["read"] });
  const { data: canReadSkills } = useHasPermissions({ skill: ["read"] });
  // Plugins are offered by their own `use` grant.
  const { data: scopedGrants } = useScopedCapabilities();
  const canDeliverPlugins = canUseAnyPlugin(scopedGrants ?? []);

  const { data: defaultGateway, isLoading: defaultGatewayLoading } =
    useDefaultMcpGateway();
  const defaultGatewayId = defaultConnectGatewayId({
    adminDefaultId: org?.connectionDefaultMcpGatewayId,
    memberDefaultId: defaultGateway?.id,
  });
  const gatewayFilters = {
    agentTypes: ["profile", "mcp_gateway"] as ("profile" | "mcp_gateway")[],
    excludeOtherPersonalAgents: true,
  };
  const gatewayPage = useAgentOptionsPage({
    filters: gatewayFilters,
    limit: 20,
    enabled: canReadGateways === true,
  });
  const gatewayReferenceIds = [pickedGatewayId, defaultGatewayId].filter(
    (id): id is string => !!id,
  );
  const { data: gatewayReferences, isPending: gatewayReferencesPending } =
    useAgentOptionsByIds({
      ids: gatewayReferenceIds,
      // Built-ins stay hidden, matching the gateway list above.
      filters: { ...gatewayFilters, excludeBuiltIn: true },
      enabled: canReadGateways === true,
    });
  // The lookup never runs without IDs, so there is nothing to wait for.
  const gatewaysPending =
    gatewayReferenceIds.length > 0 && gatewayReferencesPending;
  const gateways = useMemo<ConnectGateway[]>(
    () => [
      ...new Map(
        [
          ...(gatewayPage.data?.pages[0]?.data ?? []),
          ...(gatewayReferences ?? []),
        ].map((gateway) => [
          gateway.id,
          { ...gateway, slug: gateway.slug ?? gateway.id },
        ]),
      ).values(),
    ],
    [gatewayPage.data, gatewayReferences],
  );
  const gatewayId =
    (pickedGatewayId && gateways.some((g) => g.id === pickedGatewayId)
      ? pickedGatewayId
      : null) ??
    defaultGatewayId ??
    undefined;
  const {
    gateway: profile,
    profileQuery: { isPending: profilePending },
    accessAll,
    servers: gatewayServers,
  } = useGatewayServers(gatewayId, { withTools: showToolDetails });
  const { data: canManage } = useHasPermissions({
    organizationSettings: ["read"],
  });
  const skillsEnabled = org?.connectionSkillsEnabled === true;
  // The card shows a preview, not an eagerly downloaded catalogue.
  const { data: skillPage } = useSkillsPaginated(
    { limit: 10, offset: 0, includeContent: false },
    { enabled: skillsEnabled && canReadSkills === true },
  );

  const llmProxyEnabled = org?.connectionLlmProxyEnabled === true;
  const { data: llmProxy } = useLlmProxy({ enabled: llmProxyEnabled });
  const proxyAvailable =
    llmProxyEnabled && canReadLlmProxy === true && !!llmProxy?.id;

  const { data: guardrails } = useGuardrailsDeployment({ anyMember: true });

  const pluginsEnabled = org?.connectionPluginsEnabled === true;
  // Same eligibility and filter the setup uses to bundle plugins.
  // The plugins the Plugins list shows: the viewer's own and those shared
  // with them. One an admin reaches only through admin access is not counted
  // or installed here unasked, as the setup route does not bundle it.
  const { data: allPlugins } = usePlugins(pluginsEnabled && canDeliverPlugins, {
    access: DEFAULT_RESOURCE_ACCESS_RELATIONS,
  });
  // The OS the setup command is for: the browser's, until the user picks the
  // other command.
  const [windows, setWindows] = useState(false);
  useEffect(() => setWindows(detectPlatform() === "windows"), []);
  // The setup only bundles plugins built for the computer it runs on.
  const offeredPlugins = (
    client: ConnectClient,
    onWindows: boolean,
  ): ConnectPlugin[] =>
    (allPlugins ?? [])
      .filter(
        (p) =>
          isDeliverablePlugin(p, client.id) &&
          canUsePlugin(scopedGrants ?? [], p.id) &&
          p.supportedPlatforms.includes(
            connectPluginPlatform(onWindows ? "windows" : "macos"),
          ),
      )
      .map((p) => ({
        id: p.id,
        slug: p.pluginSlug,
        name: p.displayName,
        description: p.description,
        source: p.sourceRepo,
      }));
  const pluginsFor = (client: ConnectClient) =>
    takesPlugins(client.id) ? offeredPlugins(client, windows) : [];

  const keptPlugins = (
    client: ConnectClient,
    pluginIds: ConnectPicks["pluginIds"],
  ) => keptOf(pluginsFor(client), pluginIds);

  const baseUrl = useConnectionBaseUrl(org?.connectionBaseUrls);

  const clients = useMemo(
    () =>
      visibleClients(org?.connectionShownClientIds, org?.connectionClientOrder),
    [org?.connectionShownClientIds, org?.connectionClientOrder],
  );
  const hasClientOrder = !!org?.connectionClientOrder?.length;
  const featuredClients = hasClientOrder
    ? clients.filter((client) => client.id !== "generic")
    : INSTALLER_CLIENT_IDS.map((id) => clients.find((c) => c.id === id)).filter(
        (c): c is ConnectClient => !!c,
      );

  const skills = skillPage?.data ?? [];
  const totalSkills = skillPage?.pagination.total ?? 0;
  const skillsAvailable = skillsEnabled && skills.length > 0;
  const gateway = profile
    ? { ...profile, slug: profile.slug ?? profile.id }
    : null;
  const toolsAvailable = canReadGateways === true && !!gateway;
  const client =
    clients.find((c) => c.id === pickedClientId) ??
    clients.find((c) => c.id === org?.connectionDefaultClientId) ??
    featuredClients[0] ??
    clients[0];
  const { data: preview, isError: toolPreviewError } = useGatewayToolPreview({
    agentId: toolsAvailable ? gateway?.id : undefined,
    // Counting tokens expands every served tool schema; only do it on request.
    enabled: showToolDetails,
    client: client?.id === "claude-code" ? "claude-code" : "generic",
  });
  const listedTools = preview?.tools;
  const progressive =
    (preview?.toolExposureMode ?? profile?.toolExposureMode) ===
    "search_and_run_only";
  const totalTools = toolsAvailable ? (listedTools?.length ?? null) : 0;
  const startingTools = useMemo(
    () =>
      progressive && toolsAvailable && listedTools
        ? classifyStartingTools(listedTools.map((tool) => tool.name))
        : null,
    [progressive, toolsAvailable, listedTools],
  );
  const servers = useMemo<ConnectServer[]>(() => {
    const inventory = gatewayServers.map(
      ({ catalogName, description: _, ...server }) => ({
        ...server,
        name: catalogName ?? "Other",
      }),
    );
    if (progressive || !listedTools) return inventory;
    const byKey = new Map(inventory.map((server) => [server.key, server]));
    const groups = new Map<string, ConnectServer>();
    for (const tool of listedTools) {
      const key = tool.catalogId ?? "other";
      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          catalogId: tool.catalogId,
          name:
            byKey.get(key)?.name ??
            (key === ARCHESTRA_MCP_CATALOG_ID ? appName : "Other"),
          icon: byKey.get(key)?.icon ?? null,
          toolCount: 0,
          tools: [],
        };
        groups.set(key, group);
      }
      group.toolCount++;
      group.tools.push({
        name: tool.name.includes("__")
          ? tool.name.slice(tool.name.indexOf("__") + 2)
          : tool.name,
        description: tool.description,
      });
    }
    return [...groups.values()].sort((a, b) => b.toolCount - a.toolCount);
  }, [gatewayServers, listedTools, progressive, appName]);
  const toolTokens = useMemo(() => {
    if (!listedTools) return null;
    const byServer: Record<string, number> = {};
    let total = 0;
    for (const tool of listedTools) {
      total += tool.tokens;
      const key = tool.catalogId ?? "other";
      byServer[key] = (byServer[key] ?? 0) + tool.tokens;
    }
    const count = preview?.tokenCount;
    return {
      total: count?.total ?? total,
      // Provider counts cover the whole list; they cannot be apportioned to servers.
      byServer: count?.source === "claude-provider" ? {} : byServer,
      count,
    };
  }, [listedTools, preview?.tokenCount]);
  const partsFor = (client: ConnectClient): ConnectChoices => ({
    tools: toolsAvailable,
    skills: skillsAvailable,
    proxy: proxyAvailable && client.proxy.kind !== "unsupported",
    // Plugins come with the installer; other agents set themselves up.
    plugins:
      client.id !== "chatgpt" &&
      !usesGenericInstructions(client) &&
      pluginsFor(client).length > 0,
  });

  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);

  const footprint: ConnectFootprint = {
    skillsInstalled: skillsEnabled ? totalSkills : 0,
  };

  return {
    // Hold the skeleton until the gateway is known too: rendering without it
    // and then waiting on its profile played the page in twice.
    loading:
      orgPending ||
      (!org?.connectionDefaultMcpGatewayId && defaultGatewayLoading) ||
      // A picked gateway is only trusted once the list confirms it.
      (!!pickedGatewayId && canReadGateways === true && gatewaysPending) ||
      (!!gatewayId && profilePending),
    revalidating: orgQuery.isFetching,
    clients,
    featuredClients,
    hasClientOrder,
    defaultClientId: org?.connectionDefaultClientId ?? null,
    appName,
    gateway,
    gateways,
    defaultGatewayId,
    baseUrl,
    servers,
    totalTools,
    toolPreviewError,
    allServers: accessAll,
    skills,
    totalSkills,
    progressive,
    startingTools,
    toolTokens,
    llmProxyEnabled: proxyAvailable,
    llmProxyId: proxyAvailable ? (llmProxy?.id ?? null) : null,
    shownProviders: getConnectableProviders(org),
    skillsEnabled,
    pluginsEnabled,
    windows,
    setWindows,
    pluginsFor,
    keptPlugins,
    partsFor,
    guardrails: {
      name: "OpenAPPA",
      // No setting to read, or guardrails are unavailable: no chip at all.
      state:
        !guardrails || !guardrails.featureEnabled
          ? null
          : guardrails.active
            ? guardrails.unsupportedClientAction
            : "off",
      observing: guardrails?.active === true && guardrails.mode === "observe",
    },
    canManage: canManage === true,
    footprintFor: () => footprint,
    connectPrompt: (client, choices) => {
      // Apps with an installer run it from the terminal instead.
      if (!usesGenericInstructions(client)) return null;
      const parts = partsFor(client);
      const on = (part: keyof ConnectChoices) => parts[part] && choices[part];
      // Other agents: connect.md?client=generic checks what the app supports
      // and reads what to leave out from these params (no plugins there).
      const exclude = GENERIC_PARTS.filter((part) => !on(part));
      if (exclude.length === GENERIC_PARTS.length) return null;
      const params = new URLSearchParams({ client: "generic" });
      if (gateway && on("tools")) params.set("gateway", gateway.slug);
      if (exclude.length > 0) params.set("exclude", exclude.join(","));
      // connect.md falls back to this page's own origin.
      if (baseUrl !== `${origin}/v1`) params.set("base", baseUrl);
      return `Read ${origin}/connect.md?${decodeURIComponent(params.toString())} and connect ${client.label}.`;
    },
    installerCommand: (client, choices, windows, picks) => {
      // The plugins for the OS this command runs on, which the installer
      // reports and bundles for.
      const offered = offeredPlugins(client, windows);
      const kept = keptOf(offered, picks?.pluginIds ?? null);
      // Keeping none of the plugins is leaving plugins out.
      const exclude = CONNECT_SETUP_PARTS.filter(
        (part) =>
          // ChatGPT installs its skills plugin through the skills choice;
          // it does not deliver the separately managed hook plugins.
          !(client.id === "chatgpt" && part === "plugins") &&
          ((client.id === "pi" && part === "plugins") ||
            !choices[part] ||
            (part === "plugins" && offered.length > 0 && kept.length === 0)),
      );
      const pickedGateway =
        choices.tools && gateway && gateway.id !== defaultGatewayId
          ? gateway.slug
          : null;
      const somePlugins =
        choices.plugins && kept.length > 0 && kept.length < offered.length;
      // Two lines: fetch the installer, then run it. The continuation
      // (a backtick in PowerShell) keeps it one command when pasted.
      const [fetch, next] = windows ? ["irm", "`"] : ["curl -fsSL", "\\"];
      const flags = [
        `--url ${origin}`,
        `--client ${client.id}`,
        ...(exclude.length ? [`--exclude ${exclude.join(",")}`] : []),
        ...(pickedGateway ? [`--gateway ${pickedGateway}`] : []),
        ...(somePlugins
          ? [`--plugins ${kept.map((p) => p.slug).join(",")}`]
          : []),
      ];
      return `${fetch} ${origin}/api/client-connections/installer ${next}\n  | node - ${flags.join(" ")}`;
    },
  };
}

/** The plugins on offer that the picks keep; null picks keep them all. */
function keptOf(
  offered: ConnectPlugin[],
  pluginIds: ConnectPicks["pluginIds"],
): ConnectPlugin[] {
  if (pluginIds === null) return offered;
  const kept = new Set(pluginIds);
  return offered.filter((p) => kept.has(p.id));
}

// A progressive gateway lists only discovery tools, the controls below, and
// the UI tools an MCP Apps host must see at discovery time.
function classifyStartingTools(names: string[]): StartingTools {
  const counts: StartingTools = { discovery: 0, controls: 0, apps: 0 };
  for (const name of names) {
    const shortName = name.slice(name.lastIndexOf("__") + 2);
    if (DISCOVERY_TOOL_SHORT_NAMES.has(shortName)) counts.discovery++;
    else if (CONTROL_TOOL_SHORT_NAMES.has(shortName)) counts.controls++;
    else counts.apps++;
  }
  return counts;
}

const DISCOVERY_TOOL_SHORT_NAMES = new Set<string>([
  TOOL_SEARCH_TOOLS_SHORT_NAME,
  TOOL_RUN_TOOL_SHORT_NAME,
]);
const CONTROL_TOOL_SHORT_NAMES = new Set<string>([
  TOOL_ASK_USER_SHORT_NAME,
  ...REQUIRED_OPENAPPA_TOOL_SHORT_NAMES,
]);
