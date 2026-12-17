"use client";

import {
  DEFAULT_RESOURCE_ACCESS_RELATIONS,
  OPENCODE_PRIMARY_PROVIDERS,
  PROVIDERS_REQUIRING_BASE_URL,
  personalSubscriptionTurnedOffMessage,
  providerRequiresPerUserCredential,
  RESOURCE_ACCESS_RELATIONS,
  resolveMcpClientServerName,
  type SupportedProvider,
} from "@archestra/shared";
import {
  connectPluginPlatform,
  takesPlugins,
} from "@archestra/shared/connect-defaults";
import {
  CONNECTION_SETUP_MAX_SKILLS,
  CONNECTION_SETUP_TOKEN_TTL_MS,
  type ConnectSetupPart,
  connectionModelServesClient,
  defaultConnectionModel,
  INSTALLER_CLIENT_KEY_PROVIDERS,
  isInstallerClientId,
  isOpenCodeFamilyClient,
  PLUGIN_DELIVERY_MAX_COUNT,
} from "@archestra/shared/connection-setup";
import { useQueryClient } from "@tanstack/react-query";
import {
  Download,
  KeyRound,
  Loader2,
  RotateCcw,
  TimerOff,
  TriangleAlert,
} from "lucide-react";
import {
  type ComponentProps,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import {
  AgentSelector,
  type AgentSelectorAgent,
} from "@/components/agent-selector";
import { ConnectStep } from "@/components/connect-rail";
import { CreditWarningNotice } from "@/components/connection/credit-warning-notice";
import { CreateLlmProviderApiKeyDialog } from "@/components/create-llm-provider-api-key-dialog";
import Link from "@/components/link";
import { PROVIDER_CONFIG } from "@/components/llm-provider-api-key-form";
import { LlmProviderSelectItems } from "@/components/llm-provider-select-items";
import { ProviderIcon } from "@/components/provider-icon";
import { TerminalCard } from "@/components/terminal-surface";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { SearchableSelect } from "@/components/ui/searchable-select";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { useClientConnection } from "@/lib/client-connection.query";
import {
  clientConnectionQueryKey,
  connectionSetupSeedQueryKey,
} from "@/lib/connection-approval-query-keys";
import type { ConnectionSetupSeed } from "@/lib/connection-approval-seed";
import {
  type CreateConnectionSetupBody,
  type CreateConnectionSetupResult,
  useCreateConnectionSetup,
} from "@/lib/connection-setup.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useModelProviderCatalog } from "@/lib/integration-overrides";
import {
  useLlmModelsByProvider,
  useSyncLlmModels,
} from "@/lib/llm-models.query";
import {
  useAvailableLlmProviderApiKeys,
  useCreateLlmProviderApiKey,
} from "@/lib/llm-provider-api-keys.query";
import { useSearchParams } from "@/lib/navigation";
import {
  organizationSubscriptionName,
  organizationSubscriptionSubtitle,
} from "@/lib/organization-subscription";
import { useOrganization } from "@/lib/organization.query";
import {
  canUseAnyPlugin,
  canUsePlugin,
} from "@/lib/plugins/plugin-eligibility";
import {
  isDeliverablePlugin,
  type PluginListItem,
  usePlugins,
} from "@/lib/plugins/plugin.query";
import {
  isDocumentSeedFresh,
  useDocumentSeedFresh,
} from "@/lib/shell-deferral";
import { type SkillName, useSkillNames } from "@/lib/skills/skill.query";
import { cn } from "@/lib/utils/tailwind";
import { ClaudeDesktopGatewaySteps } from "./claude-desktop-gateway-steps";
import { ClientConnectionApproval } from "./client-connection-approval";
import {
  type ConnectClient,
  FINISH_OAUTH_FLOW_TITLE,
  type InstallerClientId,
} from "./clients";
import {
  ScriptBlock,
  SetupActionArea,
  SetupActionRow,
  TextButton,
  useCopy,
} from "./connect-page-parts";
import {
  ConnectionConsentOptions,
  type ConsentProxyMode,
  MODEL_ROUTING_SWITCH_ID,
} from "./connection-consent-options";
import {
  connectionSetupBody,
  connectionSetupInputsKey,
  connectionSetupKeyDigest,
  defaultPerUserKeyId,
  initialConnectProvider,
  kimiCodeDefaultModel,
  perUserAccountChoiceNeeded,
} from "./connection-setup-payload";
import {
  CopilotAccountCards,
  copilotAccountMissing,
} from "./copilot-account-cards";
import { DesktopHistoryNotice } from "./desktop-history-notice";
import { GatewayLink } from "./gateway-link";
import { GatewayServersSummary } from "./gateway-servers-summary";
import { OsLogos } from "./os-logos";
import { ConnectionPlatformToggle } from "./platform-select";
import {
  type ConnectPlatformOption,
  detectPlatform,
  platformLabels,
  toPlatformOption,
} from "./platform.utils";
import { SetupCommandLine } from "./setup-command-line";
import { SetupSummaryRow } from "./setup-summary-row";
import {
  SkillsMarketplaceStep,
  useSkillsMarketplaceVisible,
} from "./skills-marketplace-step";
import { TerminalBlock } from "./terminal-block";

type ConnectProxyAuth = NonNullable<CreateConnectionSetupBody["proxyAuth"]>;
/** How often an empty per-user catalog is re-read while its sync is pending. */
const PER_USER_CATALOG_POLL_MS = 15_000;
type EditableRow =
  | "gateway"
  | "proxy"
  | "model"
  | "skills"
  | "plugins"
  | "platform";

/**
 * Whether skills can ride along in the setup command: the caller can read
 * skills, and there is at least one to install. Reading is the bar because the
 * command registers the deployment's shared marketplace URL, which serves each
 * person exactly the skills they may already read — so a member installs with
 * the same one command an admin gets.
 *
 * The list is surfaced so the review step can name what will be installed. It
 * is deliberately not a per-skill choice: the shared URL stays current and
 * carries everything shared with you, so a checkbox per skill would claim
 * control the install does not have. Sharing a fixed subset is what a snapshot
 * link is for.
 */
export function useConnectSkills(enabled: boolean): {
  eligible: boolean;
  /** Up to the setup cap; `total` counts them all. */
  skills: SkillName[];
  total: number;
  loading: boolean;
} {
  const { data: canReadSkills } = useHasPermissions({ skill: ["read"] });
  // One light request: the setup command waits on it, so it must not page
  // the full list.
  const { data, isPending } = useSkillNames({
    enabled: enabled && canReadSkills === true,
  });
  const total = data?.total ?? 0;
  return {
    eligible: enabled && canReadSkills === true && total > 0,
    skills: data?.data ?? [],
    total,
    loading:
      enabled &&
      (canReadSkills === undefined || (canReadSkills && isPending === true)),
  };
}

interface ConnectCommandPanelProps {
  client: ConnectClient;
  /** null when the user can't read MCP gateways. */
  mcpGateways: (AgentSelectorAgent & { slug?: string | null })[] | null;
  /** True while the gateway list is still loading (an empty list is not final). */
  mcpGatewaysLoading?: boolean;
  mcpGatewayId: string | null;
  onMcpGatewaySelect: (id: string) => void;
  /** The org's single LLM Proxy id; null when the user can't read it (or it hasn't loaded). */
  llmProxyId: string | null;
  /** When null/undefined: all providers allowed. Otherwise: only these. */
  shownProviders?: readonly SupportedProvider[] | null;
  /** Provider pinned in the URL (bookmarkable); falls back to the first supported. */
  urlProvider: SupportedProvider | null;
  onProviderSelect: (provider: SupportedProvider) => void;
  baseUrl: string;
  /** When false, shared skills are not offered in the setup. */
  skillsEnabled?: boolean;
  /** When false, plugins are not offered in the setup. */
  pluginsEnabled?: boolean;
  /** Optional parts initially left out on the Connect page; editable here. */
  exclude?: readonly ConnectSetupPart[];
  /** Plugins the user kept on the Connect page, by slug; omitted = all. */
  pluginSlugs?: readonly string[];
  /**
   * "download": only the Claude Desktop installer download, for the Connect
   * page's band. The full review flow is what the approval page shows.
   * "row": the setup of one app of a request, for the batch approval page.
   * It shows Setup options and what keeps the setup from being made, and
   * reports the setup through `onSetupState`; the page around it approves.
   */
  variant?: "full" | "download" | "row";
  /** The download band's installer started downloading, or its command was copied. */
  onStarted?: () => void;
  /**
   * Whether the setup sends the client's model requests through the LLM
   * proxy, reported as it changes. The proxy can be on with nothing to route,
   * for example when no provider can back it.
   */
  onRoutingChange?: (routed: boolean) => void;
  /** The download band shows its terminal command instead of the installer. */
  terminal?: boolean;
  /** The Connect page's OS choice; overrides the OS detected here. */
  platform?: ConnectPlatformOption;
  /** The download band's setups, kept by the page across remounts. */
  setupCache?: DesktopSetupCache;
  /** A row's computer: the operating system its request names. */
  requestPlatform?: "macos" | "linux" | "windows";
  /** A row's starting choices: the defaults, or the app's earlier setup. */
  preset?: ConnectRowPreset;
  /** A row's setup and what keeps it from being made, whenever they change. */
  onSetupState?: (state: ConnectRowSetupState) => void;
  /** A new value makes the row's setup again, after a refused approval. */
  refreshToken?: number;
}

/**
 * Where a row's choices start, besides the parts it leaves out (`exclude`),
 * its gateway and its provider, which the row's parent passes as for any
 * panel.
 */
export interface ConnectRowPreset {
  /** The model of an earlier setup, kept while its provider stays chosen. */
  model: { provider: SupportedProvider; id: string } | null;
  /** Skills of an earlier setup; null keeps every skill offered. */
  skillIds: readonly string[] | null;
  /** Plugins of an earlier setup; null keeps every plugin offered. */
  pluginIds: readonly string[] | null;
}

/** What a row reports to the page that approves it. */
export interface ConnectRowSetupState {
  /** The prepared setup; null while it is on its way or cannot be made. */
  setupId: string | null;
  /** Why the setup cannot be made, and how to fix it; null while it can. */
  problem: string | null;
  /** What the setup gives the app, for the page shown once it is approved. */
  gives: ConnectRowGives;
}

/** What a row's setup gives its app. */
export interface ConnectRowGives {
  /** The gateway whose tools the app gets; null when there is none. */
  gateway: { id: string; name: string } | null;
  /** The name the app lists the gateway under. */
  mcpServerName: string;
  proxySelected: boolean;
  skillsSelected: boolean;
}

/** Setups the download band made, to reuse each until it expires. */
export interface DesktopSetupCache {
  /** The latest setup for each payload. */
  byKey: Map<string, CreateConnectionSetupResult>;
  /** When the band asked for each setup, by setup id. */
  requestedAt: Map<string, number>;
  /**
   * Setups still on their way, by payload, with the server's reason if it
   * refuses. A panel the page remounts waits for these too.
   */
  pending: Map<
    string,
    Promise<{
      setup: CreateConnectionSetupResult | null;
      refusal: string | null;
    }>
  >;
}

function newDesktopSetupCache(): DesktopSetupCache {
  return { byKey: new Map(), requestedAt: new Map(), pending: new Map() };
}

/**
 * Timed from the request on this computer's clock, which may differ from the
 * server's. The server makes the setup after the request starts, so a slow
 * response never shows a command the server has expired.
 */
function setupExpired(cache: DesktopSetupCache, id: string): boolean {
  return (
    (cache.requestedAt.get(id) ?? 0) + CONNECTION_SETUP_TOKEN_TTL_MS <=
    Date.now()
  );
}

/**
 * The whole "step 2" of the wizard: a terminal block whose one-time setup
 * command regenerates itself whenever a selection changes — no explicit
 * generate click. Defaults cover everything (default gateway, the LLM Proxy,
 * first supported provider, skills included); the rare overrides live behind
 * the Options disclosure.
 */
export function ConnectCommandPanel({
  client,
  mcpGateways,
  mcpGatewaysLoading = false,
  mcpGatewayId,
  onMcpGatewaySelect,
  llmProxyId,
  shownProviders,
  urlProvider,
  onProviderSelect,
  baseUrl,
  skillsEnabled = true,
  pluginsEnabled = true,
  exclude,
  pluginSlugs,
  variant = "full",
  onStarted,
  onRoutingChange,
  terminal = false,
  platform: platformChoice,
  setupCache,
  requestPlatform,
  preset,
  onSetupState,
  refreshToken = 0,
}: ConnectCommandPanelProps) {
  const searchParams = useSearchParams();
  const row = variant === "row";
  // The single-app request this page approves. A row belongs to a request
  // its page approves; the URL's request is not the row's own.
  const urlConnectRequest = row ? null : searchParams.get("connectRequest");
  // Whether this panel approves a request: the URL's, or a row's.
  const connectRequest: string | null = row ? "row" : urlConnectRequest;
  const [customizing, setCustomizing] = useState(false);
  // Once the terminal's request is approved or denied, its setup is fixed, so
  // the options to change it go away.
  const [connectRequestDecided, setConnectRequestDecided] = useState(false);
  const [downloadRequested, setDownloadRequested] = useState(false);
  // A download click still waiting for its setup.
  const [downloadPending, setDownloadPending] = useState(false);
  // The terminal command needs a prepared setup too, but no download. Once
  // shown, its setup stays prepared across switches until it expires.
  const [terminalRequested, setTerminalRequested] = useState(terminal);
  if (terminal && !terminalRequested) setTerminalRequested(true);
  const requested = downloadRequested || terminalRequested;
  const preparationEnabled = variant !== "download" || requested;
  // Optional portions start from the Connect page choices and remain editable.
  const [includeProxy, setIncludeProxy] = useState(true);
  const activeLlmProxyId = includeProxy ? llmProxyId : null;
  const showSetupSummary = !connectRequest && client.id !== "claude-desktop";
  const setupStep = showSetupSummary ? 3 : 2;
  const requestedPlatform = requestPlatform ?? searchParams.get("platform");
  const {
    eligible: skillsEligible,
    skills: allSkills,
    total: skillsTotal,
    loading: skillsLoading,
  } = useConnectSkills(skillsEnabled && preparationEnabled);
  // Providers are named the way this organization names them, so a renamed
  // provider reads the same here as in the model-provider settings.
  const providerCatalog = useModelProviderCatalog();
  // Skill selection: `null` means "all skills" (the default, and it keeps
  // including skills created later). Once the user touches any checkbox it
  // becomes an explicit snapshot of chosen ids — so an opt-out (empty set)
  // stays opted out even if the skill list refetches with new skills, and a
  // custom pick never silently gains a skill the user never saw. The set is
  // always intersected with the current list, so deleted skills drop out
  // cleanly.
  const [selectedSkillIds, setSelectedSkillIds] =
    useState<ReadonlySet<string> | null>(() =>
      preset?.skillIds ? new Set(preset.skillIds) : null,
    );
  // Plugin selection mirrors Skills: null means every compatible plugin;
  // touching a checkbox freezes an explicit id set so later refetches cannot
  // silently add a plugin the user did not review.
  const [pluginSelections, setPluginSelections] = useState<
    ReadonlyMap<string, ReadonlySet<string>>
  >(() =>
    preset?.pluginIds
      ? new Map([[client.id, new Set(preset.pluginIds)]])
      : new Map(),
  );
  const selectedSkills = useMemo(
    () =>
      selectedSkillIds === null
        ? allSkills
        : allSkills.filter((s) => selectedSkillIds.has(s.id)),
    [allSkills, selectedSkillIds],
  );
  const includeSkills = skillsEligible && selectedSkills.length > 0;

  // Plugins are offered by their own `use` grant.
  const { data: scopedGrants, isPending: pluginsPermissionPending } =
    useScopedCapabilities();
  const pluginsQueryEnabled =
    takesPlugins(client.id) &&
    pluginsEnabled &&
    canUseAnyPlugin(scopedGrants ?? []);
  // The plugins the Plugins list shows, as on the Connect page itself.
  const { data: listedPlugins, isPending: pluginsPending } = usePlugins(
    pluginsQueryEnabled,
    { access: DEFAULT_RESOURCE_ACCESS_RELATIONS },
  );
  // Plugins the installer's request (or the page that opened this panel)
  // names are asked for by name, so they are looked up among every plugin the
  // viewer may use: one an admin reaches only through admin access is left
  // out of what is bundled unasked, not out of what was asked for.
  const { data: connection } = useClientConnection(urlConnectRequest ?? "");
  const requestedPluginSlugs = connection?.plugins ?? pluginSlugs ?? null;
  const namesPlugins = pluginsQueryEnabled && !!requestedPluginSlugs?.length;
  const { data: everyUsablePlugin, isPending: requestedPluginsPending } =
    usePlugins(namesPlugins, { access: RESOURCE_ACCESS_RELATIONS });
  const requestedPluginsKey = requestedPluginSlugs?.join(",");
  const plugins = useMemo(() => {
    const listed = listedPlugins ?? [];
    const listedIds = new Set(listed.map((plugin) => plugin.id));
    const requested = new Set(requestedPluginsKey?.split(",") ?? []);
    const named = (everyUsablePlugin ?? []).filter(
      (plugin) => requested.has(plugin.pluginSlug) && !listedIds.has(plugin.id),
    );
    return [...listed, ...named].filter(
      (plugin) =>
        isDeliverablePlugin(plugin, client.id) &&
        canUsePlugin(scopedGrants ?? [], plugin.id),
    );
  }, [
    listedPlugins,
    everyUsablePlugin,
    requestedPluginsKey,
    client.id,
    scopedGrants,
  ]);
  const pluginsLoading =
    (pluginsEnabled && pluginsPermissionPending) ||
    (pluginsQueryEnabled && pluginsPending) ||
    (namesPlugins && requestedPluginsPending);

  // Toggle one skill, snapshotting the current selection into an explicit set
  // on first interaction (null → all ids, then add/remove the toggled one).
  const { data: canAttribute } = useHasPermissions({
    llmVirtualKey: ["create"],
  });
  // Keys an admin mapped for this client back its virtual key in place of the
  // user's own primary keys.
  const { data: organization } = useOrganization();
  const adminMappedProviders = useMemo(
    () =>
      new Set(
        (isInstallerClientId(client.id)
          ? (organization?.connectionClientProviderKeys?.[client.id] ?? [])
          : []
        ).map((key) => key.provider),
      ),
    [organization, client.id],
  );
  // OpenCode and Kilo Code (an OpenCode fork) share one setup and its options.
  const openCodeFamily = isOpenCodeFamilyClient(client.id);
  // How models authenticate is the admin's call, not the user's. Cursor,
  // OpenCode and Kilo Code get one virtual key for many providers. Other
  // clients get a virtual key when an admin mapped keys for them, and
  // otherwise keep the user's own provider key or subscription.
  const grokNativeSessionAllowed =
    !providerCatalog.isPersonalSubscriptionHidden("xai");
  const [grokAuthChoice, setGrokAuthChoice] = useState<
    "native-session" | "provider-key" | "virtual-key" | null
  >(null);
  const effectiveGrokAuthChoice =
    grokAuthChoice === "native-session" && !grokNativeSessionAllowed
      ? null
      : grokAuthChoice;
  const proxyAuth: ConnectProxyAuth =
    client.id === "grok-build"
      ? (effectiveGrokAuthChoice ??
        (grokNativeSessionAllowed
          ? "native-session"
          : adminMappedProviders.size > 0 && canAttribute === true
            ? "virtual-key"
            : "provider-key"))
      : client.id === "cursor" || client.id === "pi" || openCodeFamily
        ? "primary-providers"
        : adminMappedProviders.size > 0 && canAttribute === true
          ? "virtual-key"
          : "provider-key";
  const allPrimaryProviders =
    (openCodeFamily || client.id === "cursor" || client.id === "pi") &&
    proxyAuth === "primary-providers";
  // Target OS for the generated command. Auto-detected from the browser after
  // mount (kept off the initial render to avoid an SSR/hydration mismatch); the
  // user can override it in the review step.
  // A platform the URL names (the installer's request) is known on the
  // server too, so it starts selected and the first render already matches.
  const [detectedPlatform, setPlatform] = useState<ConnectPlatformOption>(() =>
    requestedPlatform === "windows" ||
    requestedPlatform === "linux" ||
    requestedPlatform === "macos"
      ? toPlatformOption(requestedPlatform)
      : "macos",
  );
  useEffect(() => {
    setPlatform(
      requestedPlatform === "windows" ||
        requestedPlatform === "linux" ||
        requestedPlatform === "macos"
        ? toPlatformOption(requestedPlatform)
        : toPlatformOption(detectPlatform()),
    );
  }, [requestedPlatform]);
  const platform = platformChoice ?? detectedPlatform;
  // Exclusions seed the optional choices; they do not restrict customization.
  // Legacy tools exclusions cannot remove the required gateway.
  const excludeKey = (connection?.exclude ?? exclude ?? []).join(",");
  const excluded = useMemo(
    () => new Set(excludeKey.split(",").filter(Boolean)),
    [excludeKey],
  );
  useEffect(() => {
    if (excluded.has("proxy")) setIncludeProxy(false);
    if (excluded.has("skills")) setSelectedSkillIds(new Set());
    if (excluded.has("plugins")) {
      setPluginSelections((current) =>
        new Map(current).set(client.id, new Set()),
      );
    }
    // A row's parts start from its defaults or its earlier setup, which
    // leave things out without asking for a look.
    if (excluded.size > 0 && !row) setCustomizing(true);
  }, [excluded, client.id, row]);
  // A gateway and plugins picked on the Connect page start selected, once
  // each list has loaded; after that the selection is the user's.
  const presetGateway = connection?.gateway ?? null;
  const presetPluginsKey = requestedPluginsKey;
  const appliedPresets = useRef({ gateway: false, plugins: false });
  useEffect(() => {
    // An empty list is one still loading on the approval page.
    if (
      !presetGateway ||
      !mcpGateways?.length ||
      appliedPresets.current.gateway
    )
      return;
    appliedPresets.current.gateway = true;
    const picked = mcpGateways.find(
      (g) => g.slug === presetGateway || g.id === presetGateway,
    );
    if (picked && picked.id !== mcpGatewayId) onMcpGatewaySelect(picked.id);
    setCustomizing(true);
  }, [presetGateway, mcpGateways, mcpGatewayId, onMcpGatewaySelect]);
  useEffect(() => {
    if (
      presetPluginsKey === undefined ||
      pluginsLoading ||
      excluded.has("plugins") ||
      appliedPresets.current.plugins
    )
      return;
    appliedPresets.current.plugins = true;
    const slugs = new Set(presetPluginsKey.split(","));
    setPluginSelections((current) =>
      new Map(current).set(
        client.id,
        new Set(
          plugins.filter((p) => slugs.has(p.pluginSlug)).map((p) => p.id),
        ),
      ),
    );
    setCustomizing(true);
  }, [presetPluginsKey, pluginsLoading, excluded, plugins, client.id]);
  // Which summary line is currently expanded for inline editing (one at a time).
  const [editing, setEditing] = useState<EditableRow | null>(null);
  const toggleEdit = (row: EditableRow) =>
    setEditing((cur) => (cur === row ? null : row));

  // Providers that have an API key the current user can resolve. Virtual-key
  // setups can only be provisioned for these — passthrough doesn't need them.
  // An account whose plan the admins turned off (API keys, a personal
  // subscription, a GitHub Copilot plan) is never offered, so a setup can't
  // bind it: each plan's own switch decides, as the server's check does.
  const { data: allAvailableKeys, isPending: availableKeysPending } =
    useAvailableLlmProviderApiKeys();
  const availableKeys = useMemo(
    () => allAvailableKeys?.filter((key) => !providerCatalog.isKeyHidden(key)),
    [allAvailableKeys, providerCatalog],
  );
  const usableOpenCodeKeys = useMemo(
    () =>
      (availableKeys ?? []).filter(
        (key) =>
          !key.requiresReauthentication &&
          (!PROVIDERS_REQUIRING_BASE_URL.has(key.provider) ||
            Boolean(key.baseUrl?.trim())),
      ),
    [availableKeys],
  );
  const configuredProviders = useMemo(
    () =>
      new Set(
        (openCodeFamily ? usableOpenCodeKeys : (availableKeys ?? [])).map(
          (key) => key.provider,
        ),
      ),
    [openCodeFamily, availableKeys, usableOpenCodeKeys],
  );

  // Providers this client can be wired to at all, narrowed by the admin
  // allow-list (independent of auth mode — used to explain the empty state).
  const supportedProviders = useMemo(() => {
    const supported =
      client.id === "cursor"
        ? [...INSTALLER_CLIENT_KEY_PROVIDERS.cursor]
        : openCodeFamily && proxyAuth !== "provider-key"
          ? [...OPENCODE_PRIMARY_PROVIDERS]
          : client.proxy.kind === "custom"
            ? client.proxy.supportedProviders
            : [];
    const shown = shownProviders ? new Set(shownProviders) : null;
    return shown && !allPrimaryProviders
      ? supported.filter((p) => shown.has(p))
      : supported;
  }, [
    client.id,
    openCodeFamily,
    client.proxy,
    shownProviders,
    allPrimaryProviders,
    proxyAuth,
  ]);

  const claudeDesktopSubscriptionHidden =
    client.id === "claude-desktop" &&
    proxyAuth === "provider-key" &&
    providerCatalog.isPersonalSubscriptionHidden("anthropic");

  // A virtual key can only be minted against a configured key, so virtual-key
  // mode never offers a provider the command would fail on. Passthrough needs
  // no key (the user brings their own at runtime).
  const providers = useMemo(() => {
    if (allPrimaryProviders) {
      const backing =
        adminMappedProviders.size > 0
          ? adminMappedProviders
          : new Set(
              usableOpenCodeKeys
                .filter((key) => key.isPrimary)
                .map((key) => key.provider),
            );
      return supportedProviders.filter((provider) => backing.has(provider));
    }
    if (claudeDesktopSubscriptionHidden) return [];
    if (proxyAuth === "native-session")
      return supportedProviders.filter((provider) => provider === "xai");
    if (proxyAuth !== "virtual-key") return supportedProviders;
    // Virtual-key mode means an admin mapped keys for this client, so its
    // providers are the mapped ones. Per-user providers (GitHub Copilot) stay:
    // the user connects their own account inline before a key is minted.
    return supportedProviders.filter(
      (p) =>
        ((adminMappedProviders.has(p) ||
          (client.id === "grok-build" && adminMappedProviders.size === 0)) &&
          configuredProviders.has(p)) ||
        providerRequiresPerUserCredential(p),
    );
  }, [
    supportedProviders,
    proxyAuth,
    configuredProviders,
    allPrimaryProviders,
    claudeDesktopSubscriptionHidden,
    usableOpenCodeKeys,
    adminMappedProviders,
    client.id,
  ]);
  // The provider the setup starts on: with the person's own account routing
  // the models, the client's own comes first (Copilot CLI → GitHub Copilot);
  // a key an admin mapped for the client keeps its place.
  const provider = initialConnectProvider({
    client,
    offered: providers,
    urlProvider,
    ownAccountRoutes: proxyAuth === "provider-key",
  });

  // GitHub Copilot is per-user: it can only run through a personal virtual key,
  // never the passthrough device flow, and the user must connect their own
  // account before a command can be generated.
  const providerIsPerUser =
    !allPrimaryProviders &&
    !!provider &&
    providerRequiresPerUserCredential(provider);
  const needsPerUserConnect =
    !!activeLlmProxyId &&
    providerIsPerUser &&
    !configuredProviders.has(provider);
  // On the command page the accounts of a per-user provider are connected in
  // the proxy editor, so it opens by itself while one is still to connect.
  useEffect(() => {
    if (needsPerUserConnect && !connectRequest) setEditing("proxy");
  }, [needsPerUserConnect, connectRequest]);

  // A per-user provider can have more than one account the user may use: their
  // own sign-in and organization plans shared with them (GitHub Copilot paid by
  // a GitHub organization). Nothing picked binds the user's own sign-in, as the
  // server does; without one, their only plan. Plans of several organizations
  // wait for a pick: each bills its own organization and serves its own models.
  const perUserKeys = useMemo(
    () =>
      providerIsPerUser
        ? (availableKeys ?? []).filter((key) => key.provider === provider)
        : [],
    [providerIsPerUser, availableKeys, provider],
  );
  const [perUserKeyChoice, setPerUserKeyChoice] = useState<string | null>(null);
  const providerKeyId =
    perUserKeyChoice && perUserKeys.some((key) => key.id === perUserKeyChoice)
      ? perUserKeyChoice
      : provider
        ? defaultPerUserKeyId(perUserKeys, provider)
        : null;
  const ownSignIns = perUserKeys.filter((key) => !key.isGithubAppKey);
  const boundPerUserKey =
    perUserKeys.find((key) => key.id === providerKeyId) ??
    ownSignIns.find((key) => key.isPrimary) ??
    ownSignIns[0] ??
    null;
  const accountChoiceNeeded =
    !!activeLlmProxyId &&
    !!provider &&
    !boundPerUserKey &&
    perUserAccountChoiceNeeded(perUserKeys, provider);
  // On the command page the choice is in the proxy editor, as the cards are.
  useEffect(() => {
    if (accountChoiceNeeded && !connectRequest) setEditing("proxy");
  }, [accountChoiceNeeded, connectRequest]);
  const perUserKeyLabel = (key: (typeof perUserKeys)[number]) =>
    key.isGithubAppKey
      ? organizationSubscriptionName(key, providerCatalog.enterprisePlanName)
      : ownSignIns.length > 1
        ? `Personal subscription · ${key.name}`
        : "Personal subscription";
  // An enterprise plan's name already says GitHub Copilot, so it stands alone
  // where a personal subscription follows the provider's name.
  const routedAccountLabel = (key: (typeof perUserKeys)[number]) =>
    key.isGithubAppKey
      ? perUserKeyLabel(key)
      : `${provider ? providerCatalog.label(provider) : "Your provider"} · ${perUserKeyLabel(key)}`;

  // Clients that persist a model during setup surface it as a reviewable
  // choice instead of hard-wiring a default. null = the provider's default;
  // reset when the provider changes so a model picked for one provider never
  // leaks onto another. Options come from the org's synced model list; with
  // none synced for the provider, a free-text field takes any model id.
  const supportsModelChoice =
    client.id === "copilot-cli" ||
    client.id === "claude-desktop" ||
    client.id === "pi" ||
    client.id === "kimi-code" ||
    client.id === "grok-build";
  const [modelChoice, setModelChoice] = useState<string | null>(null);
  const [grokCustomModel, setGrokCustomModel] = useState(false);
  // A row keeps its earlier model once its provider is the chosen one.
  const modelPresetRef = useRef(preset?.model ?? null);
  useEffect(() => {
    const kept = modelPresetRef.current;
    if (kept && provider === kept.provider) {
      modelPresetRef.current = null;
      setModelChoice(kept.id);
    } else {
      setModelChoice(null);
    }
    setGrokCustomModel(false);
  }, [provider]);
  const piModelKeyId =
    client.id === "pi" && provider
      ? (organization?.connectionClientProviderKeys?.pi?.find(
          (key) => key.provider === provider,
        )?.providerApiKeyId ??
        usableOpenCodeKeys.find(
          (key) => key.provider === provider && key.isPrimary,
        )?.id)
      : undefined;
  // A per-user provider lists the models of the account the setup binds: a
  // person's own sign-in and an enterprise plan can serve different ones.
  const perUserModelKeyId = providerIsPerUser
    ? (boundPerUserKey?.id ?? null)
    : null;
  // While that account's catalog is empty the list is polled: the server
  // syncs a new key's models as the key is created and again on its schedule
  // when the provider refused that first fetch.
  const [pollPerUserCatalog, setPollPerUserCatalog] = useState(false);
  const modelCatalog = useLlmModelsByProvider({
    apiKeyId: piModelKeyId ?? perUserModelKeyId ?? undefined,
    enabled:
      client.id === "pi"
        ? !!piModelKeyId
        : !providerIsPerUser || !!boundPerUserKey,
    refetchInterval: pollPerUserCatalog ? PER_USER_CATALOG_POLL_MS : false,
  });
  // Never seed Pi or a per-user account from another key's models, including
  // previous-key placeholder data.
  const boundCatalogPending =
    client.id === "pi"
      ? !piModelKeyId || modelCatalog.isPlaceholderData
      : !!perUserModelKeyId &&
        (modelCatalog.isPending || modelCatalog.isPlaceholderData);
  const catalogModelsByProvider = modelCatalog.modelsByProvider;
  const modelsByProvider = useMemo<Partial<typeof catalogModelsByProvider>>(
    () => (boundCatalogPending ? {} : catalogModelsByProvider),
    [boundCatalogPending, catalogModelsByProvider],
  );
  // The provider's models this client can run over the API its setup uses:
  // Copilot CLI's Responses setups leave out models served only on Chat
  // Completions, such as Claude on GitHub Copilot. Grok is not filtered here,
  // so a native Automatic choice never inherits that list.
  const providerModels = useMemo(
    () =>
      provider
        ? (modelsByProvider[provider] ?? []).filter((model) =>
            connectionModelServesClient({
              clientId: client.id,
              provider,
              supportedEndpoints: model.capabilities?.supportedEndpoints,
            }),
          )
        : [],
    [provider, modelsByProvider, client.id],
  );
  const unservedModelIds = useMemo(() => {
    const served = new Set(providerModels.map((model) => model.id));
    return new Set(
      (provider ? (modelsByProvider[provider] ?? []) : [])
        .map((model) => model.id)
        .filter((id) => !served.has(id)),
    );
  }, [provider, modelsByProvider, providerModels]);
  // Where the model list comes from: a per-user provider's connected account,
  // or a key for the provider (a synced catalog shows one exists). Without
  // either there is nothing to choose from yet, so the model control is off.
  const modelSourceConnected =
    !!provider &&
    (providerIsPerUser
      ? !!boundPerUserKey
      : configuredProviders.has(provider) ||
        (modelsByProvider[provider] ?? []).length > 0);
  // The bound account's catalog: still loading, or synced but empty. An empty
  // one is refreshed once from here (quietly; the outcome shows inline) and
  // polled meanwhile, so the person never types a model id by hand.
  const perUserCatalogLoading =
    providerIsPerUser && !!perUserModelKeyId && boundCatalogPending;
  const perUserCatalogEmpty =
    providerIsPerUser &&
    !!perUserModelKeyId &&
    !boundCatalogPending &&
    !!provider &&
    (modelsByProvider[provider] ?? []).length === 0;
  const syncModels = useSyncLlmModels({ silent: true });
  const { mutate: runModelSync, isPending: modelSyncPending } = syncModels;
  const syncedCatalogKeyRef = useRef<string | null>(null);
  useEffect(() => {
    setPollPerUserCatalog(perUserCatalogEmpty);
    if (!perUserCatalogEmpty || !perUserModelKeyId) return;
    if (syncedCatalogKeyRef.current === perUserModelKeyId) return;
    syncedCatalogKeyRef.current = perUserModelKeyId;
    runModelSync();
  }, [perUserCatalogEmpty, perUserModelKeyId, runModelSync]);
  // Why the bound account still lists no models, once a refresh has settled;
  // null while one is still to come or the list is being fetched again.
  const modelSyncOutcome = (() => {
    if (!perUserCatalogEmpty || !boundPerUserKey) return null;
    if (modelSyncPending || modelCatalog.isFetching) return null;
    const account = perUserKeyLabel(boundPerUserKey);
    if (syncModels.isError) {
      return `The model list of your ${account} could not be refreshed.`;
    }
    if (!syncModels.isSuccess) return null;
    const failure = syncModels.data?.failures.find(
      (item) => item.apiKeyId === boundPerUserKey.id,
    );
    if (failure?.requiresReauthentication) {
      return `GitHub refused the sign-in of your ${account}. Reconnect it on the Model Providers page.`;
    }
    if (failure) {
      return `GitHub Copilot did not answer the model request for your ${account}.`;
    }
    return `GitHub Copilot lists no models for your ${account}.`;
  })();
  const modelCatalogWaiting =
    perUserCatalogLoading || (perUserCatalogEmpty && modelSyncOutcome === null);
  const recommendedModel =
    supportsModelChoice && provider
      ? client.id === "claude-desktop"
        ? "claude-haiku-4-5-20251001"
        : (defaultConnectionModel({
            provider,
            allowProviderDefault:
              client.id === "grok-build" && proxyAuth === "provider-key",
            modelIds: providerModels.map((model) => model.id),
          }) ?? kimiCodeDefaultModel(client.id, provider))
      : null;
  const selectedModel =
    supportsModelChoice && provider ? (modelChoice ?? recommendedModel) : null;
  const grokAutomaticModel =
    client.id === "grok-build" && provider === "xai" && modelChoice === null;
  const effectiveModel = grokAutomaticModel
    ? null
    : client.id === "grok-build"
      ? selectedModel?.trim() || null
      : selectedModel;
  const modelOptions = useMemo(() => {
    if (!supportsModelChoice || !provider) return [];
    const ids = providerModels.map((m) => m.id);
    // the current value stays selectable even when it's not in the synced list
    return Array.from(new Set(effectiveModel ? [effectiveModel, ...ids] : ids));
  }, [supportsModelChoice, provider, providerModels, effectiveModel]);
  const grokCatalogModels = providerModels.map((model) => model.id);
  const grokModelSelection =
    grokCustomModel ||
    (modelChoice !== null && !grokCatalogModels.includes(modelChoice))
      ? "custom"
      : modelChoice === null
        ? "automatic"
        : `catalog:${modelChoice}`;

  // Per-user providers always use virtual-key auth (no passthrough tab). This
  // is derived rather than written back into `proxyAuth`: overwriting the
  // stored choice would flip the panel into virtual-key mode for good, which
  // filters keyless providers out of the tabs — so picking GitHub Copilot
  // once would hide the other providers until the next page load.
  const effectiveProxyAuth: ConnectProxyAuth = providerIsPerUser
    ? "virtual-key"
    : proxyAuth;

  const gateway = mcpGateways?.find((g) => g.id === mcpGatewayId) ?? null;
  // The LLM Proxy may be available without a usable provider (e.g. virtual-key
  // mode with no configured providers); keep it for the row/editor, but it
  // only joins the command when a provider is also resolved.
  const hasProxy = activeLlmProxyId !== null;
  // Cursor's tools and skills don't depend on its models: without a key to
  // route or permission to mint one, its setup just leaves the models alone.
  const cursorRoutingUnavailable =
    client.id === "cursor" && (!provider || canAttribute !== true);
  // OpenCode's one virtual key for every primary provider needs permission to
  // mint it. Until that permission is known, nothing is generated.
  const primaryRoutingBlocked =
    hasProxy &&
    allPrimaryProviders &&
    client.id !== "cursor" &&
    canAttribute !== true;
  const proxyActive =
    !!(activeLlmProxyId && provider) &&
    !cursorRoutingUnavailable &&
    !primaryRoutingBlocked;
  // Reported once the keys and the permission that decide it are known, so a
  // note that follows it does not come and go while they load.
  useEffect(() => {
    if (availableKeysPending || canAttribute === undefined) return;
    onRoutingChange?.(proxyActive);
  }, [onRoutingChange, proxyActive, availableKeysPending, canAttribute]);
  // A virtual key is called for, but nothing can back it: the client routes only
  // providers with no configured key (and none are per-user). Like Cursor, the
  // setup then goes ahead without model routing, and a notice says why and how
  // to add a key. Tools, skills, and plugins don't depend on it.
  const virtualKeyUnbacked =
    hasProxy &&
    !provider &&
    client.id !== "cursor" &&
    (proxyAuth === "virtual-key" || allPrimaryProviders);
  const requiredPluginPlatform = connectPluginPlatform(platform);
  // The selection follows the client across OS changes. Compatibility is a
  // filter, not permission to re-add something the user explicitly removed.
  const pluginSelectionContext = client.id;
  const selectedPluginIds =
    pluginSelections.get(pluginSelectionContext) ?? null;
  const compatiblePlugins = plugins.filter((plugin) =>
    plugin.supportedPlatforms.includes(requiredPluginPlatform),
  );
  const selectedPlugins =
    selectedPluginIds === null
      ? compatiblePlugins
      : compatiblePlugins.filter((plugin) => selectedPluginIds.has(plugin.id));
  const incompatiblePlugins = plugins.filter(
    (plugin) => !plugin.supportedPlatforms.includes(requiredPluginPlatform),
  );
  const togglePlugin = useCallback(
    (pluginId: string, checked: boolean) =>
      setPluginSelections((current) => {
        const currentIds = current.get(pluginSelectionContext) ?? null;
        const next = new Set(currentIds ?? plugins.map((plugin) => plugin.id));
        if (checked) next.add(pluginId);
        else next.delete(pluginId);
        return new Map(current).set(pluginSelectionContext, next);
      }),
    [plugins, pluginSelectionContext],
  );
  const hasRunnableAnything = Boolean(
    gateway ||
    proxyActive ||
    includeSkills ||
    (pluginsEnabled && selectedPlugins.length),
  );
  const hasAnything = Boolean(
    hasRunnableAnything || (pluginsEnabled && plugins.length > 0),
  );
  // One setup carries a bounded number of plugins and skills. A selection over
  // either limit is explained here instead of sent: the backend would refuse
  // it, and the approval page would wait for a setup that never arrives.
  const optionsPlace = connectRequest ? " in Setup options" : "";
  // The approval page's reason while the person has no account for a per-user
  // provider: the cards that connect one are in Setup options.
  const accountProblem =
    needsPerUserConnect && provider
      ? `Connect ${indefiniteArticle(providerCatalog.label(provider))} ${providerCatalog.label(provider)} account${optionsPlace} to approve.`
      : accountChoiceNeeded && provider
        ? `Choose the ${providerCatalog.label(provider)} account this setup uses${optionsPlace}. Each organization's plan is billed for its own requests.`
        : null;
  const modelProblem =
    supportsModelChoice &&
    proxyActive &&
    !grokAutomaticModel &&
    !needsPerUserConnect &&
    !accountChoiceNeeded &&
    !modelCatalogWaiting &&
    (!effectiveModel ||
      (client.id === "grok-build" &&
        !/^[\x20-\x7E]{1,128}$/.test(effectiveModel)) ||
      (client.id === "pi" &&
        (!provider ||
          !(modelsByProvider[provider] ?? []).some(
            (item) => item.id === effectiveModel,
          ))))
      ? client.id === "grok-build"
        ? "Enter a model ID served by the selected provider (1–128 printable characters)."
        : providerIsPerUser && boundPerUserKey
          ? perUserCatalogEmpty
            ? `${modelSyncOutcome} Retry the refresh in Setup options.`
            : `None of the models your ${perUserKeyLabel(boundPerUserKey)} serves is available through the Responses API, which ${client.label} connects through. Choose another account.`
          : provider && !modelSourceConnected
            ? `Add ${indefiniteArticle(providerCatalog.label(provider))} ${providerCatalog.label(provider)} key to list the models ${client.label} can run, or choose a provider with one${optionsPlace}.`
            : "Choose a model served by your provider, or sync its model catalog before connecting."
      : null;
  const selectionProblem =
    [
      modelProblem,
      supportsModelChoice &&
      proxyActive &&
      provider &&
      effectiveModel &&
      unservedModelIds.has(effectiveModel)
        ? `${effectiveModel} is served only through Chat Completions on ${providerCatalog.label(provider)}, and ${client.label} connects through the Responses API. Choose another model.`
        : null,
      client.id === "pi" && (!gateway || !proxyActive)
        ? "Pi requires both an MCP gateway and an LLM proxy. Keep tools and model routing enabled."
        : null,
      pluginsEnabled && selectedPlugins.length > PLUGIN_DELIVERY_MAX_COUNT
        ? `${formatCount(selectedPlugins.length)} plugins are selected, but one setup can install at most ${formatCount(PLUGIN_DELIVERY_MAX_COUNT)}. Choose ${formatCount(PLUGIN_DELIVERY_MAX_COUNT)} or fewer${optionsPlace}, or turn plugins off.`
        : null,
      includeSkills && skillsTotal > CONNECTION_SETUP_MAX_SKILLS
        ? `${formatCount(skillsTotal)} skills are shared with you, but one setup can include at most ${formatCount(CONNECTION_SETUP_MAX_SKILLS)}. Turn skills off${optionsPlace} to connect without them.`
        : null,
    ]
      .filter(Boolean)
      .join(" ") || null;
  // What the approval page reports above the card and on the Approve button.
  const approvalProblem = accountProblem ?? selectionProblem;
  useEffect(() => {
    if (client.id === "grok-build" && modelProblem) setCustomizing(true);
  }, [client.id, modelProblem]);
  useEffect(() => {
    // The download band prepares nothing until asked, so it stays quiet too.
    if (
      selectionProblem &&
      preparationEnabled &&
      !(client.id === "grok-build" && selectionProblem === modelProblem)
    ) {
      toast.error(selectionProblem, { id: SETUP_LIMIT_TOAST_ID });
    }
  }, [selectionProblem, preparationEnabled, client.id, modelProblem]);
  // The approval page can't approve until the problem is fixed in Setup
  // options, so they open by themselves and stay open once the user has
  // something to change there; an account still to connect counts, its cards
  // are there. Judged only after the lists that decide it load: the model
  // default is unknown until the catalog arrives. A Grok model problem is
  // opened by its own effect and stays off this page-level notice.
  const optionsRequired =
    !!connectRequest &&
    ((selectionProblem !== null &&
      !(client.id === "grok-build" && selectionProblem === modelProblem)) ||
      needsPerUserConnect ||
      accountChoiceNeeded) &&
    !availableKeysPending &&
    !modelCatalog.isLoading &&
    !modelCatalogWaiting;
  useEffect(() => {
    if (optionsRequired) setCustomizing(true);
  }, [optionsRequired]);

  // The setup command only registers the MCP gateway (`claude mcp add`); the
  // gateway authenticates over OAuth, so the user still finishes the handshake
  // in their client. Surface that as an explicit final step — mirrors the
  // Claude Desktop panel's "Finish the OAuth flow" step. The gateway is the
  // thing being authorized, so the step is gateway-gated.
  const showOAuthStep =
    !connectRequest && client.id === "claude-code" && !!gateway;
  const showDesktopGatewayStep =
    !connectRequest && client.id === "claude-desktop" && !!gateway;
  // The script installs skills itself for everyone who can read them, so the
  // wizard never grows an extra step here. The marketplace step appears only
  // when there is no script to carry them: nothing to connect at all (below),
  // or a client without a generated command.
  const marketplaceVisible = useSkillsMarketplaceVisible(client);
  const skillsStepAvailable = skillsEnabled && marketplaceVisible;
  const appName = useAppName();
  // The exact name the script registers the gateway under — referenced in the
  // OAuth step so the user can find it in the `claude /mcp` list.
  const oauthServerName = resolveMcpClientServerName({
    gatewayName: gateway?.name ?? "",
    appName,
    isPersonalGateway: gateway?.isPersonalGateway,
  });

  // Passthrough setups also get a personal passthrough virtual key wired into the
  // command (best-effort: only when the user can mint one) so requests are
  // attributed to the user. Applies to Claude Code (Anthropic subscription or
  // the user's own Bedrock credentials), Codex (the user's own OpenAI key), and
  // OpenCode (its locally authenticated supported providers).
  // Used purely to tailor the passthrough description copy — the backend
  // provisions it automatically; there is no separate UI choice.
  const passthroughAttributes =
    canAttribute === true &&
    (((client.id === "claude-code" || client.id === "claude-desktop") &&
      (provider === "anthropic" || provider === "bedrock")) ||
      ((client.id === "codex" ||
        client.id === "chatgpt" ||
        client.id === "pi") &&
        provider === "openai") ||
      (client.id === "kimi-code" &&
        (provider === "kimi-code" || provider === "kimi")) ||
      openCodeFamily ||
      client.id === "grok-build");

  // The backend's reason for refusing each setup request, by its body, so a
  // request's reason cannot be mixed up with another's.
  const refusalsRef = useRef(new WeakMap<object, string>());
  const { mutateAsync: createSetup, isPending } = useCreateConnectionSetup({
    onRefused: (message, body) => {
      refusalsRef.current.set(body, message);
    },
  });
  // Creating the personal key invalidates the available-keys query, so once the
  // user connects, `configuredProviders` updates and the command auto-generates.
  const createPerUserKey = useCreateLlmProviderApiKey();
  const connectOwnCopilot = async (token: string) => {
    if (!provider) return;
    try {
      await createPerUserKey.mutateAsync({
        name: providerCatalog.label(provider),
        provider,
        apiKey: token,
      });
      // availableKeys invalidates → the command auto-generates.
    } catch {
      // handleApiError already surfaced the failure (e.g. no seat)
    }
  };
  // Virtual keys are minted from a provider key. When none of the client's
  // providers has one, offer to add it inline (gated on the create permission);
  // the create mutation invalidates the available-keys query, so this section
  // re-resolves the moment the key lands.
  const { data: canCreateProviderKey } = useHasPermissions({
    llmProviderApiKey: ["create"],
  });
  const [showAddProviderKey, setShowAddProviderKey] = useState(false);
  const [result, setResult] = useState<CreateConnectionSetupResult | null>(
    null,
  );
  // Why the latest setup request was refused; null while none has failed.
  const [failure, setFailure] = useState<string | null>(null);
  const failed = failure !== null;
  const failureMessage = failure
    ? `Could not prepare the setup: ${asSentence(failure)}`
    : null;

  const setupPlatform =
    connectRequest && requestedPlatform === "linux" && platform === "macos"
      ? "linux"
      : platform;
  // A row tells its page the setup to approve, or why there is none yet.
  const rowProblem = !row
    ? null
    : (approvalProblem ??
      failureMessage ??
      (!hasRunnableAnything &&
      !mcpGatewaysLoading &&
      !skillsLoading &&
      !pluginsLoading &&
      !availableKeysPending
        ? NOTHING_TO_CONNECT_PROBLEM
        : null));
  const rowSetupId = rowProblem ? null : (result?.id ?? null);
  const onSetupStateRef = useRef(onSetupState);
  onSetupStateRef.current = onSetupState;
  const rowGatewayId = gateway?.id ?? null;
  const rowGatewayName = gateway?.name ?? "";
  const rowSkillsSelected = skillsEligible && includeSkills;
  useEffect(() => {
    if (row) {
      onSetupStateRef.current?.({
        setupId: rowSetupId,
        problem: rowProblem,
        gives: {
          gateway: rowGatewayId
            ? { id: rowGatewayId, name: rowGatewayName }
            : null,
          mcpServerName: oauthServerName,
          proxySelected: proxyActive,
          skillsSelected: rowSkillsSelected,
        },
      });
    }
  }, [
    row,
    rowSetupId,
    rowProblem,
    rowGatewayId,
    rowGatewayName,
    oauthServerName,
    proxyActive,
    rowSkillsSelected,
  ]);

  // One key per distinct setup payload. The effect below regenerates when it
  // changes; the ref guards against an older in-flight response overwriting a
  // newer one.
  const inputsKey = connectionSetupInputsKey({
    clientId: client.id as InstallerClientId,
    platform: setupPlatform,
    baseUrl,
    gatewayId: gateway?.id ?? null,
    proxyId: proxyActive ? activeLlmProxyId : null,
    provider: proxyActive ? provider : null,
    proxyAuth: proxyActive ? effectiveProxyAuth : null,
    primaryKeyIds: allPrimaryProviders
      ? (availableKeys ?? [])
          .filter((key) => key.isPrimary)
          .map((key) => key.id)
          .sort()
      : null,
    providerKeyId: proxyActive && providerIsPerUser ? providerKeyId : null,
    model: proxyActive ? effectiveModel : null,
    // Sorted so reorderings of the same selection don't regenerate.
    skillIds: includeSkills ? selectedSkills.map((s) => s.id).sort() : null,
    pluginIds: pluginsEnabled
      ? selectedPlugins.map((plugin) => plugin.id).sort()
      : null,
    // A row's setup records which lists were left on everything offered, so
    // a later update of the app offers what is new by then (design §7.5).
    // The other variants leave the key as it was.
    ...(row
      ? {
          skillsDefault: includeSkills && selectedSkillIds === null,
          pluginsDefault:
            pluginsEnabled &&
            selectedPluginIds === null &&
            selectedPlugins.length > 0,
        }
      : {}),
  });
  // A setup the server prepared for this document's first payload (see
  // `firstConnectionSetupInputs`): Approve is ready at first paint, and the
  // browser prepares nothing while the payload stays the same.
  const queryClient = useQueryClient();
  // Adopted once, on the first render of the document it was prepared for.
  // A later mount of this URL prepares a fresh setup: the seeded one may have
  // expired or been used.
  const [seededSetup] = useState(() => {
    if (!urlConnectRequest) return null;
    const query = queryClient.getQueryCache().find<ConnectionSetupSeed>({
      queryKey: connectionSetupSeedQueryKey(urlConnectRequest),
      exact: true,
    });
    return isDocumentSeedFresh(queryClient, query)
      ? (query?.state.data ?? null)
      : null;
  });
  useEffect(() => {
    if (!urlConnectRequest || !seededSetup) return;
    queryClient.removeQueries({
      queryKey: connectionSetupSeedQueryKey(urlConnectRequest),
      exact: true,
    });
  }, [urlConnectRequest, seededSetup, queryClient]);
  // The approval reads came with the document, so every input of the first
  // payload is here on the first render and the first preparation can start
  // at once. Without the seed the lists land one by one; the first
  // preparation then waits for them to settle, like any later change.
  const seededApproval = useDocumentSeedFresh(
    clientConnectionQueryKey(urlConnectRequest ?? ""),
  );
  const seededSetupId =
    seededSetup && seededSetup.keyDigest === connectionSetupKeyDigest(inputsKey)
      ? seededSetup.id
      : null;
  const latestKeyRef = useRef(inputsKey);
  latestKeyRef.current = inputsKey;
  // The payload of the setup in `result`, so an effect run with the same
  // payload keeps it instead of preparing it again.
  const preparedKeyRef = useRef<string | null>(null);
  // Whether a preparation has started. The first starts at once; later ones
  // wait for the user to stop changing the selection.
  const preparationStartedRef = useRef(false);
  // The seeded setup stands in for `result` while the page's payload is the
  // one it was prepared for.
  const adoptedSetupId =
    seededSetupId &&
    (!preparationStartedRef.current || preparedKeyRef.current === inputsKey)
      ? seededSetupId
      : null;

  // Every setup made here, by payload, and when each was requested. A setup
  // works for a fixed time from its creation, so switching back to earlier
  // choices (another OS, say) reuses its setup until then.
  const setupCacheRef = useRef(setupCache ?? newDesktopSetupCache());

  const runGeneration = useCallback(
    async (key: string) => {
      const body = connectionSetupBody(key);
      if (!body) return;
      setResult(null);
      setFailure(null);
      const cache = setupCacheRef.current;
      // A setup for these choices may already be on its way, asked for before
      // a mode or OS switch or a remount: wait for it instead of another.
      let request = cache.pending.get(key);
      if (!request) {
        const requestedAt = Date.now();
        request = createSetup(body)
          .then((setup) => {
            if (setup) {
              cache.requestedAt.set(setup.id, requestedAt);
              cache.byKey.set(key, setup);
            }
            return {
              setup,
              refusal: setup ? null : (refusalsRef.current.get(body) ?? null),
            };
          })
          .finally(() => cache.pending.delete(key));
        cache.pending.set(key, request);
      }
      const { setup: created, refusal } = await request;
      if (latestKeyRef.current !== key) return; // stale response
      setDownloadPending(false);
      preparedKeyRef.current = created ? key : null;
      setResult(created);
      setFailure(created ? null : (refusal ?? "the server gave no reason"));
    },
    [createSetup],
  );

  // The refresh a row's page asked for last; a new one makes the setup again.
  const handledRefreshRef = useRef(refreshToken);
  useEffect(() => {
    if (handledRefreshRef.current !== refreshToken) {
      handledRefreshRef.current = refreshToken;
      preparedKeyRef.current = null;
    }
    // Don't try to generate a command until the setup can actually be produced:
    // not before a per-user account is connected, not for a virtual key that
    // has no provider key to mint from, and not for a selection over a delivery
    // limit — the backend would reject each of these (or the script would
    // silently drop the proxy).
    if (
      !preparationEnabled ||
      !hasRunnableAnything ||
      skillsLoading ||
      pluginsLoading ||
      needsPerUserConnect ||
      accountChoiceNeeded ||
      modelCatalogWaiting ||
      selectionProblem !== null ||
      (primaryRoutingBlocked && canAttribute === undefined)
    ) {
      preparedKeyRef.current = null;
      setResult(null);
      setFailure(null);
      return;
    }
    // The same payload as the prepared setup: keep it, and Approve stays on.
    if (preparedKeyRef.current === inputsKey) return;
    // The server prepared the first payload with the document.
    if (!preparationStartedRef.current && seededSetupId) {
      preparationStartedRef.current = true;
      preparedKeyRef.current = inputsKey;
      return;
    }
    // Back to choices made earlier on the download band: their setup is
    // still good until it expires. A download always gets a new one.
    const earlier = setupCacheRef.current.byKey.get(inputsKey);
    if (
      variant === "download" &&
      !downloadPending &&
      earlier &&
      !setupExpired(setupCacheRef.current, earlier.id)
    ) {
      preparationStartedRef.current = true;
      preparedKeyRef.current = inputsKey;
      setResult(earlier);
      setFailure(null);
      return;
    }
    // The download band prepares a setup only for what it shows: the
    // terminal command, or an installer someone clicked for.
    if (variant === "download" && !terminal && !downloadPending) return;
    preparedKeyRef.current = null;
    setResult(null);
    setFailure(null);
    const timer = setTimeout(
      () => {
        preparationStartedRef.current = true;
        void runGeneration(inputsKey);
      },
      preparationStartedRef.current || !seededApproval ? 350 : 0,
    );
    return () => clearTimeout(timer);
  }, [
    variant,
    terminal,
    downloadPending,
    seededApproval,
    inputsKey,
    preparationEnabled,
    hasRunnableAnything,
    skillsLoading,
    pluginsLoading,
    needsPerUserConnect,
    accountChoiceNeeded,
    modelCatalogWaiting,
    selectionProblem,
    primaryRoutingBlocked,
    canAttribute,
    runGeneration,
    seededSetupId,
    refreshToken,
  ]);

  // A setup works for a fixed time, so the band marks it expired on time
  // instead of offering a command that would fail. The time runs from when
  // the band asked for the setup (see setupExpired).
  const [expiredSetupId, setExpiredSetupId] = useState<string | null>(null);
  useEffect(() => {
    if (variant !== "download" || !result) return;
    const id = result.id;
    const expiresAt =
      (setupCacheRef.current.requestedAt.get(id) ?? Date.now()) +
      CONNECTION_SETUP_TOKEN_TTL_MS;
    const expire = () => setExpiredSetupId(id);
    const timer = setTimeout(expire, Math.max(0, expiresAt - Date.now()));
    // A timer can pause while the computer sleeps, and background tabs slow
    // it down, so the clock is checked again whenever the page comes back.
    const recheck = () => {
      if (Date.now() >= expiresAt) expire();
    };
    document.addEventListener("visibilitychange", recheck);
    window.addEventListener("focus", recheck);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", recheck);
      window.removeEventListener("focus", recheck);
    };
  }, [variant, result]);
  const expired = !!result && expiredSetupId === result.id;
  const resultRef = useRef(result);
  resultRef.current = result;
  // Each download makes a new setup: installing one uses it up, so a second
  // download must not hand back the same one.
  const prepareFresh = () => {
    setDownloadPending(true);
    if (preparedKeyRef.current === inputsKey) void runGeneration(inputsKey);
    else setDownloadRequested(true);
  };
  // Switching to the terminal command keeps the current setup until it
  // expires. The clock decides: the expiry timer may not have fired yet.
  const wasTerminalRef = useRef(terminal);
  useEffect(() => {
    const shown = resultRef.current;
    if (
      terminal &&
      !wasTerminalRef.current &&
      shown &&
      setupExpired(setupCacheRef.current, shown.id) &&
      preparedKeyRef.current === latestKeyRef.current
    ) {
      void runGeneration(latestKeyRef.current);
    }
    wasTerminalRef.current = terminal;
  }, [terminal, runGeneration]);

  // Each summary line owns its inline editor. A line is editable only when it
  // has a real choice (e.g. more than one gateway); otherwise no "Change".
  const canPickGateway =
    !!gateway && mcpGateways !== null && mcpGateways.length > 1;
  const grokCredentialPicker =
    client.id === "grok-build" ? (
      <EditorField label="Credentials">
        <Select
          value={proxyAuth}
          onValueChange={(value) =>
            setGrokAuthChoice(
              value as "native-session" | "provider-key" | "virtual-key",
            )
          }
        >
          <SelectTrigger aria-label="Grok credentials" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {grokNativeSessionAllowed ? (
              <SelectItem value="native-session">
                {`Your ${providerCatalog.personalSubscriptionLabel("xai")} subscription (native login)`}
              </SelectItem>
            ) : null}
            <SelectItem value="provider-key">
              Your own API key (passthrough)
            </SelectItem>
            <SelectItem
              value="virtual-key"
              disabled={!canAttribute || configuredProviders.size === 0}
            >
              A personal virtual key
            </SelectItem>
          </SelectContent>
        </Select>
      </EditorField>
    ) : null;
  const gatewayEditor = canPickGateway ? (
    <div className="grid gap-3">
      {mcpGateways && mcpGateways.length > 1 && gateway && (
        <EditorField label="Gateway">
          <AgentSelector
            mode="single"
            flat
            className="w-full"
            agents={mcpGateways}
            remote={{
              filters: {
                agentTypes: ["profile", "mcp_gateway"],
                excludeOtherPersonalAgents: true,
              },
            }}
            value={gateway.id}
            onValueChange={onMcpGatewaySelect}
            placeholder="Select gateway"
            searchPlaceholder="Search gateways…"
          />
        </EditorField>
      )}
    </div>
  ) : null;

  const platformEditor = (
    <EditorField label="Platform">
      <ConnectionPlatformToggle
        value={platform}
        onValueChange={setPlatform}
        ariaLabel="Select a platform"
        dataTestId="connect-platform-select"
      />
    </EditorField>
  );

  // A virtual key is minted from a key for one of the providers THIS client
  // routes through the proxy (e.g. Claude Code → Anthropic/Bedrock), not from
  // any provider key you happen to have. Naming them keeps "no key" from
  // reading as "you have no keys at all".
  const supportedNames = supportedProviders.map((p) =>
    providerCatalog.label(p),
  );
  const noVirtualKeyReason =
    supportedNames.length === 0
      ? "None of this client's providers has a key to mint a virtual key from."
      : supportedNames.length === 1
        ? `${client.label} routes ${supportedNames[0]}, which has no key to mint a virtual key from.`
        : `${client.label} routes ${formatList(supportedNames)}, none of which has a key to mint a virtual key from.`;
  // Brand the "add a key" CTA to the one provider a single-provider client
  // routes (e.g. Codex → OpenAI), matching how the per-user gate is branded to
  // its client. With several providers there's nothing single to name, so the
  // wording stays generic.
  const soleProvider =
    supportedProviders.length === 1 ? supportedProviders[0] : null;
  const addKeyPhrase = soleProvider
    ? `${indefiniteArticle(providerCatalog.label(soleProvider))} ${providerCatalog.label(soleProvider)} key`
    : "a provider key";
  const providerKeyDialogDescription =
    supportedNames.length === 0
      ? "Add a provider API key so a virtual key can be minted from it."
      : `Add a provider API key so a virtual key can be minted from it. ${client.label} routes ${formatList(supportedNames)}, so a key for one of those unlocks the virtual-key option for this client.`;

  const cursorProxyEditor = (
    <EditorField label="Model routing">
      <p className="text-xs text-muted-foreground">
        {canAttribute !== true ? (
          <span>
            Routing Cursor's models needs permission to create virtual keys.
            Setup leaves them as they are.
          </span>
        ) : providers.length ? (
          <span>
            {`Cursor's models go through the ${appName} Unified Model API with a personal virtual key for ${formatList(providers.map((p) => providerCatalog.label(p)))}. Setup writes the router URL and key into Cursor's settings.`}
          </span>
        ) : (
          <span>{CURSOR_NO_KEYS_MESSAGE}</span>
        )}
      </p>
    </EditorField>
  );

  // Which of the user's accounts the provider bills, when there is a choice.
  // Empty until the person picks one of several organizations' plans.
  const accountPicker =
    proxyActive &&
    provider &&
    perUserKeys.length > 1 &&
    (boundPerUserKey || accountChoiceNeeded) ? (
      <Select
        value={boundPerUserKey?.id ?? ""}
        onValueChange={setPerUserKeyChoice}
      >
        <SelectTrigger
          aria-label={`${providerCatalog.label(provider)} account`}
          aria-invalid={accountChoiceNeeded}
          size="sm"
        >
          <SelectValue placeholder="Choose an account" />
        </SelectTrigger>
        <SelectContent>
          {perUserKeys.map((key) => (
            <SelectItem
              key={key.id}
              value={key.id}
              description={
                key.isGithubAppKey
                  ? organizationSubscriptionSubtitle(key)
                  : `Your own ${providerCatalog.label(provider)} sign-in`
              }
            >
              {perUserKeyLabel(key)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    ) : null;
  // The GitHub Copilot accounts still to connect, as on the Model Providers
  // page: both before any is connected, then the one not in use. They have one
  // place, under the provider, on the command page and the approval page alike.
  const hiddenCopilotPlans = {
    personal: providerCatalog.isCopilotPlanHidden("personal"),
    enterprise: providerCatalog.isCopilotPlanHidden("enterprise"),
  };
  const accountCards =
    proxyActive &&
    provider === "github-copilot" &&
    providerIsPerUser &&
    copilotAccountMissing(perUserKeys, hiddenCopilotPlans) ? (
      <CopilotAccountCards
        keys={perUserKeys}
        hiddenPlans={hiddenCopilotPlans}
        pending={createPerUserKey.isPending}
        onToken={connectOwnCopilot}
      />
    ) : null;

  const proxyEditor = !hasProxy ? null : client.id === "cursor" ? (
    cursorProxyEditor
  ) : (
    <div className="grid gap-3">
      {grokCredentialPicker}
      {/* Users pick a provider only for their own key or subscription; an
          admin-mapped virtual key already fixes it. */}
      {proxyAuth === "provider-key" && providers.length > 1 && (
        <EditorField label="Provider">
          <Select
            value={provider ?? undefined}
            onValueChange={onProviderSelect}
          >
            <SelectTrigger aria-label="Provider">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <LlmProviderSelectItems
                options={providers.map((provider) => ({
                  value: provider,
                  name: providerCatalog.label(provider),
                  icon: PROVIDER_CONFIG[provider].icon,
                }))}
              />
            </SelectContent>
          </Select>
        </EditorField>
      )}
      {accountPicker && (
        <EditorField label="Account">{accountPicker}</EditorField>
      )}
      {accountCards && (
        <EditorField label={perUserKeys.length ? "Other accounts" : "Accounts"}>
          {accountCards}
        </EditorField>
      )}
      <EditorField label="Model routing">
        <div className="grid gap-1.5">
          <p className="text-xs text-muted-foreground">
            {allPrimaryProviders ? (
              <span>
                {providers.length
                  ? `Create a personal virtual key for all primary model providers you can access, and make their models available in ${client.label}. Providers you sign in to from ${client.label} itself, such as a ChatGPT or Claude subscription, go through the proxy too.`
                  : "No usable primary model providers are available. Mark a compatible model provider key as primary."}
              </span>
            ) : effectiveProxyAuth === "native-session" ? (
              <span>
                {`Reuses your native ${providerCatalog.personalSubscriptionLabel("xai")} login, model names and model selection. Grok refreshes its original credentials directly; nothing is copied. Use /login inside Grok to renew your login. ${appName} protection appears in the session receipt. No API key or organization model catalog is required. MCP authorization is a separate sign-in.`}
              </span>
            ) : effectiveProxyAuth === "provider-key" ? (
              client.id === "claude-desktop" ? (
                claudeDesktopSubscriptionHidden ? (
                  <span>
                    {personalSubscriptionTurnedOffMessage(
                      providerCatalog.overrides,
                      "anthropic",
                    )}
                  </span>
                ) : (
                  <span>
                    {`The installer opens ${providerCatalog.personalSubscriptionLabel("anthropic", "Claude")} subscription sign-in and configures Desktop. Your token stays on your computer.`}
                  </span>
                )
              ) : client.id === "grok-build" ? (
                <span>
                  {`Requests use your own ${provider === "xai" ? "XAI_API_KEY" : provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"}. The key stays on your computer until Grok sends it through the proxy.${grokNativeSessionAllowed ? ` Choose native login instead to use your ${providerCatalog.personalSubscriptionLabel("xai")} subscription.` : ""}`}
                  {passthroughAttributes ? (
                    <span>
                      {" "}
                      A personal passthrough key attributes requests to you
                      without replacing your provider credential.
                    </span>
                  ) : null}
                </span>
              ) : passthroughAttributes ? (
                <span>
                  Only the base URL changes: requests keep using your own API
                  key or subscription, and a personal passthrough virtual key in
                  the command attributes them to you.
                </span>
              ) : (
                <span>
                  Only the base URL changes: requests keep using your own API
                  key or subscription (e.g. a Claude or ChatGPT plan).
                </span>
              )
            ) : providerIsPerUser && provider ? (
              <span>
                {`${providerCatalog.label(provider)} runs through a personal virtual key for the account you connect.`}
              </span>
            ) : providers.length === 0 ? (
              canCreateProviderKey ? (
                <>
                  <span>{noVirtualKeyReason} </span>
                  <UnstyledButton
                    type="button"
                    className="font-medium text-foreground underline underline-offset-2 hover:text-primary"
                    onClick={() => setShowAddProviderKey(true)}
                    data-testid="connect-auth-add-provider-key"
                  >
                    Add {addKeyPhrase}
                  </UnstyledButton>
                  <span>.</span>
                </>
              ) : (
                <span>
                  {`${noVirtualKeyReason} Ask an admin to add ${addKeyPhrase}.`}
                </span>
              )
            ) : (
              <span>
                {`Models use a personal virtual key for ${formatList(providers.map((p) => providerCatalog.label(p)))}, backed by the provider keys your admin chose for ${client.label}.`}
              </span>
            )}
          </p>
        </div>
      </EditorField>
    </div>
  );

  // What gets a model list, while there is none to choose from.
  const modelSourceHint =
    !provider || modelSourceConnected ? null : accountChoiceNeeded ? (
      <span>Choose an account above to list the models it serves.</span>
    ) : providerIsPerUser ? (
      <span>
        {`Connect your ${providerCatalog.label(provider)} account above to list the models it serves.`}
      </span>
    ) : (
      <>
        <span>
          {`Add ${indefiniteArticle(providerCatalog.label(provider))} ${providerCatalog.label(provider)} key to list the models ${client.label} can run.`}
        </span>
        {canCreateProviderKey ? (
          <>
            <span> </span>
            <UnstyledButton
              type="button"
              className="font-medium text-foreground underline underline-offset-2 hover:text-primary"
              onClick={() => setShowAddProviderKey(true)}
              data-testid="connect-model-add-provider-key"
            >
              Add a key
            </UnstyledButton>
          </>
        ) : (
          <span> Ask an admin to add one.</span>
        )}
      </>
    );
  const modelEditor =
    supportsModelChoice && provider ? (
      <div
        className={
          client.id === "grok-build" ? "grid min-w-0 gap-1.5" : "grid gap-1.5"
        }
      >
        <EditorField label="Model">
          {client.id === "grok-build" ? (
            <div className="grid min-w-0 gap-2">
              <Select
                value={grokModelSelection}
                onValueChange={(value) => {
                  setGrokCustomModel(value === "custom");
                  setModelChoice(
                    value === "automatic"
                      ? null
                      : value === "custom"
                        ? (modelChoice ?? "")
                        : value.slice("catalog:".length),
                  );
                }}
              >
                <SelectTrigger aria-label="Model" className="w-full min-w-0">
                  <SelectValue className="min-w-0 truncate" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="automatic">
                    {provider === "xai"
                      ? proxyAuth === "native-session"
                        ? "Automatic — current subscription default"
                        : "Automatic — latest available at setup"
                      : `Automatic (recommended)${recommendedModel ? ` — ${recommendedModel}` : ""}`}
                  </SelectItem>
                  {Array.from(new Set(grokCatalogModels)).map((id) => (
                    <SelectItem key={id} value={`catalog:${id}`}>
                      {id}
                    </SelectItem>
                  ))}
                  <SelectItem value="custom">Custom model…</SelectItem>
                </SelectContent>
              </Select>
              {grokModelSelection === "custom" && (
                <EditorField label="Custom model ID (advanced)">
                  <Input
                    value={modelChoice ?? ""}
                    onChange={(event) => setModelChoice(event.target.value)}
                    placeholder="Model id"
                    aria-label="Custom model ID"
                    aria-invalid={!!modelProblem}
                  />
                </EditorField>
              )}
            </div>
          ) : modelCatalogWaiting ? (
            <div className="grid gap-1.5" data-testid="connect-model-loading">
              <Skeleton className="h-9 w-full" />
              <p className="text-xs text-muted-foreground">
                {`Loading the models your ${boundPerUserKey ? perUserKeyLabel(boundPerUserKey) : "account"} serves…`}
              </p>
            </div>
          ) : perUserCatalogEmpty ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>{modelSyncOutcome}</span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={modelSyncPending}
                onClick={() => runModelSync()}
                data-testid="connect-model-retry"
              >
                <RotateCcw />
                <span>Retry</span>
              </Button>
            </div>
          ) : modelSourceHint ? (
            <SearchableSelect
              value=""
              onValueChange={() => {}}
              items={[]}
              ariaLabel="Model"
              placeholder="Select model"
              className="w-full"
              disabled
            />
          ) : modelOptions.length > 1 || providerIsPerUser ? (
            <SearchableSelect
              value={effectiveModel ?? ""}
              onValueChange={setModelChoice}
              items={modelOptions.map((id) => ({ value: id, label: id }))}
              ariaLabel="Model"
              placeholder="Select model"
              searchPlaceholder="Search models..."
              emptyMessage="No models found."
              className="w-full"
            />
          ) : (
            <Input
              value={effectiveModel ?? ""}
              onChange={(event) => setModelChoice(event.target.value || null)}
              placeholder="Model id"
              aria-label="Model"
            />
          )}
        </EditorField>
        <p className="text-xs text-muted-foreground">
          {modelSourceHint ?? (
            <>
              <span>
                {client.id === "claude-desktop"
                  ? "Selected by default in Claude Desktop after setup"
                  : client.id === "pi"
                    ? "Selected by the printed Pi launch command"
                    : client.id === "kimi-code"
                      ? "Saved in Kimi Code's provider entry by the setup script"
                      : client.id === "grok-build"
                        ? provider === "xai"
                          ? proxyAuth === "native-session"
                            ? "Automatic keeps your native model preference or the account default. Reuses your native login and authenticated catalog; no API key or organization catalog is required. Select models inside Grok with /model or -m; each selection stays protected"
                            : "Automatic verifies xAI’s current coding recommendation against models available to your account, locally at setup or launch. Catalog and Custom choices stay pinned"
                          : "Automatic is recommended; choose Custom model only for an advanced deployment"
                        : "Saved as Copilot CLI's model by the setup script"}
                {providerIsPerUser && boundPerUserKey
                  ? ` — the models your ${perUserKeyLabel(boundPerUserKey)} serves.`
                  : ` — pick a model your ${providerCatalog.label(provider)} access serves.`}
              </span>
              {unservedModelIds.size > 0 && (
                <span>
                  {` Models served only through Chat Completions are not listed: ${client.label} connects through the Responses API.`}
                </span>
              )}
            </>
          )}
        </p>
        {client.id === "grok-build" && modelProblem && (
          <InlineNotice variant="error" role="alert">
            <TriangleAlert aria-hidden />
            <InlineNoticeText>{modelProblem}</InlineNoticeText>
          </InlineNotice>
        )}
      </div>
    ) : null;

  const skillsEditor = (
    <div className="grid gap-2">
      <label
        className="flex items-center gap-2 text-sm font-medium"
        htmlFor="connect-include-skills"
      >
        <Checkbox
          id="connect-include-skills"
          // All or nothing: the shared marketplace URL has no per-skill knob,
          // so "all" (null) and "none" (empty set) are the only honest states.
          checked={selectedSkills.length > 0}
          onCheckedChange={(checked) =>
            setSelectedSkillIds(checked === true ? null : new Set())
          }
        />
        Install shared skills
      </label>
      <p className="pl-6 text-xs text-muted-foreground">
        Everything shared with you is installed, and stays current as skills are
        added or removed. To share a fixed subset instead, use a snapshot link.
      </p>
    </div>
  );

  const pluginsEditor =
    compatiblePlugins.length > 0 ? (
      <div className="grid gap-2">
        <label
          className="flex items-center gap-2 text-sm font-medium"
          htmlFor="connect-include-plugins"
        >
          <Checkbox
            id="connect-include-plugins"
            checked={
              selectedPlugins.length === compatiblePlugins.length
                ? true
                : selectedPlugins.length === 0
                  ? false
                  : "indeterminate"
            }
            onCheckedChange={(checked) => {
              setPluginSelections((current) => {
                const next = new Map(current);
                if (checked === true) next.delete(pluginSelectionContext);
                else next.set(pluginSelectionContext, new Set());
                return next;
              });
            }}
          />
          Install compatible plugins
        </label>
        <ul className="grid max-h-56 gap-1.5 overflow-y-auto pl-6">
          {compatiblePlugins.map((plugin) => (
            <li key={plugin.id}>
              <label
                className="flex items-center gap-2 text-sm"
                htmlFor={`connect-plugin-${plugin.id}`}
              >
                <Checkbox
                  id={`connect-plugin-${plugin.id}`}
                  checked={
                    selectedPluginIds === null ||
                    selectedPluginIds.has(plugin.id)
                  }
                  onCheckedChange={(checked) =>
                    togglePlugin(plugin.id, checked === true)
                  }
                />
                <span>{plugin.displayName}</span>
              </label>
            </li>
          ))}
        </ul>
      </div>
    ) : null;

  const noVirtualKeyMessage = claudeDesktopSubscriptionHidden
    ? personalSubscriptionTurnedOffMessage(
        providerCatalog.overrides,
        "anthropic",
      )
    : client.id === "cursor"
      ? CURSOR_NO_KEYS_MESSAGE
      : allPrimaryProviders
        ? `No usable primary model providers are available, so ${client.label} connects without model routing. Mark a compatible provider key as primary to route its models.`
        : supportedNames.length === 1
          ? `${client.label} only routes ${supportedNames[0]}, which has no key configured for a virtual key.`
          : `None of ${client.label}'s providers have a key configured for a virtual key.`;
  const pluginCountLabel =
    selectedPlugins.length === compatiblePlugins.length
      ? `${selectedPlugins.length} plugin${selectedPlugins.length === 1 ? "" : "s"}`
      : `${selectedPlugins.length} of ${compatiblePlugins.length} plugins`;
  const commandStatus = pluginsLoading
    ? "Loading plugins"
    : needsPerUserConnect
      ? `Connect ${provider ? providerCatalog.label(provider) : "your provider"} to generate the setup command`
      : accountChoiceNeeded
        ? `Choose the ${provider ? providerCatalog.label(provider) : "provider"} account to generate the setup command`
        : modelCatalogWaiting
          ? "Loading the models your account serves"
          : selectionProblem
            ? selectionProblem
            : failed
              ? "Setup command generation failed"
              : result || adoptedSetupId
                ? "Setup command ready"
                : hasRunnableAnything
                  ? "Generating setup command"
                  : "No setup command selected";

  // The approval page's setup options: how models authenticate is shown, not
  // chosen — an admin's per-client key mapping decides it.
  const consentProxyMode: ConsentProxyMode =
    virtualKeyUnbacked || primaryRoutingBlocked || cursorRoutingUnavailable
      ? "unavailable"
      : allPrimaryProviders
        ? "all-providers"
        : providerIsPerUser
          ? "per-user"
          : !provider
            ? "unavailable"
            : effectiveProxyAuth === "virtual-key"
              ? "admin-key"
              : "own-key";
  const consentProviderPicker =
    proxyAuth === "provider-key" && providers.length > 1 ? (
      <Select value={provider ?? undefined} onValueChange={onProviderSelect}>
        <SelectTrigger
          aria-label="Provider"
          size={client.id === "grok-build" ? "default" : "sm"}
          className={client.id === "grok-build" ? "w-full" : undefined}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <LlmProviderSelectItems
            options={providers.map((p) => ({
              value: p,
              name: providerCatalog.label(p),
              icon: PROVIDER_CONFIG[p].icon,
            }))}
          />
        </SelectContent>
      </Select>
    ) : null;

  const consentOptions = (
    <ConnectionConsentOptions
      // A row's parts are spaced by the row around them.
      className={row ? "mb-0" : undefined}
      open={customizing || optionsRequired}
      onOpenChange={(next) => setCustomizing(next || optionsRequired)}
      required={optionsRequired}
      clientLabel={client.label}
      tools={
        mcpGatewayId && mcpGateways !== null
          ? {
              gateways: mcpGateways,
              gatewayFilters: {
                agentTypes: ["profile", "mcp_gateway"],
                excludeOtherPersonalAgents: true,
              },
              selectedGatewayId: mcpGatewayId,
              onGatewaySelect: onMcpGatewaySelect,
            }
          : null
      }
      proxy={
        llmProxyId
          ? {
              include: includeProxy,
              setInclude: setIncludeProxy,
              mode: consentProxyMode,
              ownKeyLabel:
                client.id === "grok-build"
                  ? proxyAuth === "native-session"
                    ? `Your ${providerCatalog.personalSubscriptionLabel("xai")} subscription (native login)`
                    : "Your own API key (passthrough)"
                  : undefined,
              providerLabels:
                (effectiveProxyAuth === "provider-key" || providerIsPerUser) &&
                provider
                  ? [providerCatalog.label(provider)]
                  : providers.map((p) => providerCatalog.label(p)),
              accountLabel:
                providerIsPerUser && boundPerUserKey
                  ? routedAccountLabel(boundPerUserKey)
                  : accountChoiceNeeded
                    ? "Choose an account"
                    : null,
              providerPicker: grokCredentialPicker ? (
                <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                  {grokCredentialPicker}
                  <EditorField label="Provider">
                    {consentProviderPicker ?? (
                      <Input
                        aria-label="Provider"
                        value={provider ? providerCatalog.label(provider) : ""}
                        readOnly
                      />
                    )}
                  </EditorField>
                </div>
              ) : (
                consentProviderPicker
              ),
              accountPicker,
              accountCards,
              modelPicker: proxyActive ? modelEditor : null,
              stackedModelFields: client.id === "grok-build",
            }
          : null
      }
      skills={
        skillsEligible
          ? {
              include: selectedSkills.length > 0,
              setInclude: (value) =>
                setSelectedSkillIds(value ? null : new Set()),
              names: allSkills.map((skill) => skill.name),
              total: skillsTotal,
            }
          : null
      }
      plugins={
        pluginsEnabled && compatiblePlugins.length > 0
          ? {
              all: compatiblePlugins,
              selectedIds: new Set(selectedPlugins.map((p) => p.id)),
              setSelectedIds: (ids) =>
                setPluginSelections((current) =>
                  new Map(current).set(pluginSelectionContext, ids),
                ),
            }
          : null
      }
      // A row sets up the computer that asked; its OS is not a choice.
      platform={
        row ? undefined : (
          <ConnectionPlatformToggle
            value={platform}
            onValueChange={setPlatform}
            ariaLabel="Select a platform"
            dataTestId="connect-platform-select"
          />
        )
      }
    />
  );
  // Until the lists that decide it have loaded, "nothing to connect" is not
  // known yet: the normal layout shows, preparing, instead of a panel that a
  // moment later turns into it.
  const choicesLoading =
    mcpGatewaysLoading ||
    skillsLoading ||
    pluginsLoading ||
    availableKeysPending;
  // What keeps the setup from being made, and the notices about it.
  const setupNotices = (
    <>
      <CreditWarningNotice
        warning={
          result?.creditWarning ??
          (adoptedSetupId ? seededSetup?.creditWarning : undefined)
        }
      />
      {/* Notices about model routing wait for the lists they describe. */}
      {hasRunnableAnything &&
        !choicesLoading &&
        (primaryRoutingBlocked && canAttribute === false ? (
          <InlineNotice variant="info">
            <InlineNoticeText>
              {`Routing ${client.label}'s models needs permission to create virtual keys, so it connects without model routing.`}
            </InlineNoticeText>
          </InlineNotice>
        ) : claudeDesktopSubscriptionHidden && hasProxy && includeProxy ? (
          <InlineNotice variant="info">
            <InlineNoticeText>{noVirtualKeyMessage}</InlineNoticeText>
          </InlineNotice>
        ) : virtualKeyUnbacked && allPrimaryProviders ? (
          <InlineNotice variant="info">
            <InlineNoticeText>{noVirtualKeyMessage}</InlineNoticeText>
          </InlineNotice>
        ) : virtualKeyUnbacked ? (
          <div className="rounded-xl border bg-card">
            <ProviderKeyGate
              reason={noVirtualKeyReason}
              provider={soleProvider}
              addKeyPhrase={addKeyPhrase}
              canAddKey={canCreateProviderKey === true}
              onAddKey={() => setShowAddProviderKey(true)}
            />
          </div>
        ) : null)}
      {approvalProblem &&
      !(client.id === "grok-build" && approvalProblem === modelProblem) ? (
        <InlineNotice variant="error" role="alert">
          <TriangleAlert aria-hidden />
          <InlineNoticeText>{approvalProblem}</InlineNoticeText>
        </InlineNotice>
      ) : connectRequest && failureMessage ? (
        <InlineNotice
          variant="error"
          role="alert"
          action={
            <Button
              variant="outline"
              size="xs"
              onClick={() => runGeneration(inputsKey)}
            >
              <span>Retry setup</span>
            </Button>
          }
        >
          <TriangleAlert aria-hidden />
          <InlineNoticeText>{failureMessage}</InlineNoticeText>
        </InlineNotice>
      ) : null}
    </>
  );

  if (row) {
    // Without a box of its own: the page around it places the notices, and
    // a row with nothing to say takes no room.
    return (
      <>
        {consentOptions}
        <output className="sr-only" aria-live="polite">
          {commandStatus}
        </output>
        {rowProblem === NOTHING_TO_CONNECT_PROBLEM ? (
          <InlineNotice variant="error" role="alert">
            <TriangleAlert aria-hidden />
            <InlineNoticeText>{NOTHING_TO_CONNECT_PROBLEM}</InlineNoticeText>
          </InlineNotice>
        ) : (
          setupNotices
        )}
        <CreateLlmProviderApiKeyDialog
          open={showAddProviderKey}
          onOpenChange={setShowAddProviderKey}
          title={`Add ${addKeyPhrase}`}
          description={providerKeyDialogDescription}
          defaultValues={
            provider && !providerIsPerUser
              ? { provider }
              : supportedProviders[0]
                ? { provider: supportedProviders[0] }
                : undefined
          }
          allowedProviders={supportedProviders}
          onSuccess={() => setShowAddProviderKey(false)}
        />
      </>
    );
  }

  if (variant === "download") {
    return (
      <DesktopDownload
        installerUrl={result?.installerUrl ?? null}
        command={result?.command ?? null}
        pending={downloadPending}
        failed={failed}
        expired={expired}
        onPrepare={prepareFresh}
        onRetry={() => runGeneration(inputsKey)}
        onStarted={onStarted}
        terminal={terminal}
        sizingCommand={desktopSizingCommand(baseUrl, platform)}
        gate={
          !requested || skillsLoading
            ? null
            : !hasRunnableAnything
              ? "Everything is left out. Choose at least one thing to include."
              : needsPerUserConnect
                ? `${commandStatus}. Use the Prompt option, or ask your admin.`
                : accountChoiceNeeded
                  ? `${commandStatus}.`
                  : selectionProblem
        }
      />
    );
  }

  if (!hasAnything && !choicesLoading) {
    // Nothing to put in a setup command — but skills install from their own
    // marketplace URL, so a caller who can read them still has something to do.
    return (
      <>
        <ConnectStep
          variant="wizard"
          number={2}
          title={showSetupSummary ? "Review the setup" : "Nothing to connect"}
          last={!skillsStepAvailable}
        >
          <NothingToConnectPanel />
        </ConnectStep>
        {skillsStepAvailable && (
          <ConnectStep
            variant="wizard"
            number={3}
            title="Install shared skills"
            last
          >
            <SkillsMarketplaceStep client={client} />
          </ConnectStep>
        )}
      </>
    );
  }

  return (
    <>
      {showSetupSummary && (
        <ConnectionSection compact={false} number={2} title="Review the setup">
          <ul className="grid gap-2">
            {gateway && (
              <SetupSummaryRow
                editable={!!gatewayEditor}
                isEditing={editing === "gateway"}
                onToggle={() => toggleEdit("gateway")}
                editor={gatewayEditor}
                changeTestId="connect-change-gateway"
                detail={<GatewayServersSummary gatewayId={gateway.id} />}
              >
                Connect{" "}
                <GatewayLink
                  gateway={gateway}
                  className="font-medium text-foreground"
                />{" "}
                for tools
              </SetupSummaryRow>
            )}
            {hasProxy && (
              <SetupSummaryRow
                done={proxyActive}
                editable
                isEditing={editing === "proxy"}
                onToggle={() => toggleEdit("proxy")}
                editor={proxyEditor}
                changeTestId="connect-change-proxy"
              >
                {client.id === "cursor" ? (
                  <span>
                    {!cursorRoutingUnavailable
                      ? `Route Cursor's models (${providers.length} ${providers.length === 1 ? "provider" : "providers"}) through the Unified Model API using a virtual key`
                      : "Cursor keeps its own models"}
                  </span>
                ) : allPrimaryProviders ? (
                  <span>
                    {providers.length
                      ? `Route all primary model providers (${providers.length}) through the LLM Proxy using a virtual key`
                      : `No usable primary model providers available for ${client.label}`}
                  </span>
                ) : !provider ? (
                  noVirtualKeyMessage
                ) : effectiveProxyAuth === "virtual-key" ? (
                  <>
                    Route{" "}
                    <span className="font-medium text-foreground">
                      {providerIsPerUser && boundPerUserKey?.isGithubAppKey
                        ? perUserKeyLabel(boundPerUserKey)
                        : providerCatalog.label(provider)}
                    </span>{" "}
                    {providerIsPerUser &&
                      boundPerUserKey &&
                      !boundPerUserKey.isGithubAppKey && (
                        <span>({perUserKeyLabel(boundPerUserKey)}) </span>
                      )}
                    through{" "}
                    <ResourceLink href="/llm/proxy">the LLM Proxy</ResourceLink>{" "}
                    using{" "}
                    <span className="font-medium text-foreground">
                      a virtual key
                    </span>
                  </>
                ) : (
                  <span>
                    Passthrough to{" "}
                    <span className="font-medium text-foreground">
                      {providerCatalog.label(provider)}
                    </span>{" "}
                    through{" "}
                    <span className="font-medium text-foreground">
                      the LLM Proxy
                    </span>{" "}
                    using{" "}
                    <span className="font-medium text-foreground">
                      {client.id === "claude-desktop"
                        ? `your ${providerCatalog.personalSubscriptionLabel("anthropic", "Claude")} subscription`
                        : "your provider key"}
                    </span>
                  </span>
                )}
              </SetupSummaryRow>
            )}
            {supportsModelChoice && proxyActive && provider && (
              <SetupSummaryRow
                done
                editable
                isEditing={editing === "model"}
                onToggle={() => toggleEdit("model")}
                editor={modelEditor}
                changeTestId="connect-change-model"
              >
                Run <span>{client.label}</span> with{" "}
                <span className="font-medium text-foreground">
                  {grokAutomaticModel
                    ? proxyAuth === "native-session"
                      ? "your current native subscription default"
                      : "the latest available xAI coding model"
                    : (effectiveModel ?? "a model you choose")}
                </span>
              </SetupSummaryRow>
            )}
            {skillsEligible && (
              <SetupSummaryRow
                done={includeSkills}
                editable
                isEditing={editing === "skills"}
                onToggle={() => toggleEdit("skills")}
                editor={skillsEditor}
                changeTestId="connect-change-skills"
                detail={
                  includeSkills ? (
                    <SkillNamesLine
                      skills={selectedSkills}
                      total={skillsTotal}
                    />
                  ) : undefined
                }
              >
                {includeSkills ? (
                  <>
                    <span>Install </span>
                    <ResourceLink href="/skills">
                      <span>
                        <span>{skillsTotal} shared skill</span>
                        {skillsTotal === 1 ? null : <span>s</span>}
                      </span>
                    </ResourceLink>
                  </>
                ) : (
                  <span>Shared skills not installed</span>
                )}
              </SetupSummaryRow>
            )}
            {pluginsEnabled && plugins.length > 0 && (
              <SetupSummaryRow
                done={selectedPlugins.length > 0 && client.id !== "cursor"}
                editable={!!pluginsEditor}
                isEditing={editing === "plugins"}
                onToggle={() => toggleEdit("plugins")}
                editor={pluginsEditor}
                changeTestId="connect-change-plugins"
                detail={
                  <PluginsDetail
                    plugins={selectedPlugins}
                    incompatiblePlugins={incompatiblePlugins}
                    clientId={client.id as InstallerClientId}
                    platform={platform}
                  />
                }
              >
                {compatiblePlugins.length === 0 ? (
                  <span>
                    No compatible plugins for {platformLabels[platform]}
                  </span>
                ) : selectedPlugins.length === 0 ? (
                  <span>Plugins not installed</span>
                ) : client.id === "cursor" ? (
                  <span>
                    Install{" "}
                    <ResourceLink href="/plugins">
                      {pluginCountLabel}
                    </ResourceLink>{" "}
                    manually
                  </span>
                ) : (
                  <span>
                    Install{" "}
                    <ResourceLink href="/plugins">
                      {pluginCountLabel}
                    </ResourceLink>
                  </span>
                )}
              </SetupSummaryRow>
            )}
            <SetupSummaryRow
              editable
              isEditing={editing === "platform"}
              onToggle={() => toggleEdit("platform")}
              editor={platformEditor}
              changeTestId="connect-change-platform"
            >
              Run on{" "}
              <span className="inline-flex items-center gap-1.5 align-middle font-medium text-foreground">
                <OsLogos platform={platform} />
                {platformLabels[platform]}
              </span>
            </SetupSummaryRow>
          </ul>
        </ConnectionSection>
      )}

      <ConnectionSection
        compact={!!connectRequest}
        number={setupStep}
        title={
          connectRequest
            ? "Approve the connection"
            : client.id === "claude-desktop"
              ? "Install the connection"
              : "Run the setup script"
        }
        last={!showOAuthStep && !showDesktopGatewayStep}
      >
        {!showSetupSummary &&
          connectRequest &&
          !connectRequestDecided &&
          consentOptions}
        {!showSetupSummary && !connectRequest && (
          <Collapsible
            open={customizing}
            onOpenChange={setCustomizing}
            className="mb-4"
          >
            <CollapsibleTrigger asChild>
              <Button
                variant="link"
                className="h-auto p-0 underline underline-offset-4"
              >
                <span>
                  {customizing ? "Done customizing" : "Customize setup"}
                </span>
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-3 grid max-w-lg gap-4">
              {gatewayEditor}
              {llmProxyId && (
                <IncludeCheckbox
                  id="connect-include-proxy"
                  checked={includeProxy}
                  onCheckedChange={setIncludeProxy}
                >
                  Route model requests through the LLM Proxy
                </IncludeCheckbox>
              )}
              {proxyEditor}
              {proxyActive && modelEditor}
              {skillsEligible && skillsEditor}
              {pluginsEnabled && pluginsEditor}
              {platformEditor}
            </CollapsibleContent>
          </Collapsible>
        )}
        <div className="flex flex-col gap-3">
          {client.id === "claude-desktop" && (
            <p className="text-sm text-muted-foreground">
              Only Claude Desktop is needed. Finish active Desktop tasks before
              setup restarts the app.
            </p>
          )}
          {/* A decided request has no options left to change. */}
          {client.id === "claude-desktop" &&
            proxyActive &&
            !connectRequestDecided && (
              <DesktopHistoryNotice
                withReturnGuidance
                keepSync={
                  <>
                    <span>
                      {connectRequest
                        ? "To keep sync, turn off"
                        : "To keep sync, clear"}
                    </span>{" "}
                    <span className="font-medium">
                      {connectRequest
                        ? "Model routing"
                        : "Route model requests through the LLM Proxy"}
                    </span>{" "}
                    in{" "}
                    <TextButton
                      className="font-medium"
                      onClick={() => {
                        setCustomizing(true);
                        // The section renders on this click: focus its proxy
                        // control on the next frame.
                        requestAnimationFrame(() =>
                          document
                            .getElementById(
                              connectRequest
                                ? MODEL_ROUTING_SWITCH_ID
                                : "connect-include-proxy",
                            )
                            ?.focus(),
                        );
                      }}
                    >
                      <span>
                        {connectRequest ? "Setup options" : "Customize setup"}
                      </span>
                    </TextButton>
                    .
                  </>
                }
              />
            )}
          <output
            className="sr-only"
            aria-live="polite"
            data-testid="connect-command-status"
          >
            {commandStatus}
          </output>
          {setupNotices}
          <div
            className={cn(
              "overflow-hidden rounded-xl border",
              connectRequest || client.id === "claude-desktop"
                ? "bg-card"
                : "border-terminal-edge bg-terminal shadow-sm dark:shadow-lg",
            )}
          >
            {!hasRunnableAnything && !choicesLoading ? (
              <div className="px-5 py-4 text-sm text-muted-foreground">
                No selected resource can be configured for this client and
                operating system. Choose another platform or add a connection
                resource.
              </div>
            ) : (needsPerUserConnect || accountChoiceNeeded) &&
              provider &&
              !connectRequest ? (
              <PerUserConnectNotice
                providerLabel={providerCatalog.label(provider)}
                choose={accountChoiceNeeded}
              />
            ) : connectRequest ? (
              <ClientConnectionApproval
                key={connectRequest}
                requestId={connectRequest}
                setupId={result?.id ?? adoptedSetupId ?? undefined}
                setupProblem={
                  approvalProblem ??
                  (failureMessage
                    ? `${failureMessage} Adjust Setup options, then select Retry setup.`
                    : null)
                }
                clientId={client.id}
                platform={setupPlatform}
                gateway={
                  gateway ? { id: gateway.id, name: gateway.name } : null
                }
                mcpServerName={oauthServerName}
                onDecided={() => setConnectRequestDecided(true)}
                proxySelected={proxyActive}
                skillsSelected={skillsEligible && includeSkills}
              />
            ) : client.id === "claude-desktop" && result?.installerUrl ? (
              <div className="space-y-3 p-5 text-foreground">
                <Button asChild variant="outline" size="sm">
                  <a href={result.installerUrl} download>
                    <Download className="size-3.5" />
                    <span>Download installer</span>
                  </a>
                </Button>
                <p className="text-sm leading-relaxed text-muted-foreground">
                  Open Claude Desktop Settings → Extensions and install the
                  downloaded .MCPB file. Your browser guides you through
                  sign-in, then setup closes and reopens Desktop.
                </p>
                <details className="text-xs text-muted-foreground">
                  <summary className="cursor-pointer">
                    Terminal setup, for Claude Desktop already in third-party
                    mode
                  </summary>
                  <p className="mt-2">
                    The terminal option requires Python 3.9+ and Claude Code for
                    subscription sign-in.
                  </p>
                  <TerminalCard className="mt-2">
                    <SetupCommandLine
                      command={result.command}
                      pending={false}
                      failed={false}
                      onRetry={() => runGeneration(inputsKey)}
                    />
                  </TerminalCard>
                </details>
              </div>
            ) : (
              <SetupCommandLine
                command={result?.command ?? null}
                pending={isPending || (!result && !failed && !selectionProblem)}
                failed={failed}
                onRetry={() => runGeneration(inputsKey)}
              />
            )}
          </div>

          {!connectRequest && (
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-xs text-muted-foreground">
              <span className="max-w-2xl">
                {client.id === "claude-desktop" ? (
                  <span>
                    The installer expires in 15 minutes. Already using a
                    third-party Desktop profile? Use the terminal option. You
                    can remove the setup helper from Desktop Extensions
                    afterward.
                  </span>
                ) : (
                  <span>
                    The command downloads a one-time setup script (expires in 15
                    minutes) and pipes it straight to{" "}
                    {platform === "windows" ? "PowerShell" : "Bash"} on{" "}
                    {platformLabels[platform]}. The script applies the setup
                    reviewed above by editing your client config in place — it
                    isn&apos;t undone automatically, so revert manually if you
                    need to.
                  </span>
                )}
              </span>
              <UnstyledButton
                type="button"
                onClick={() => runGeneration(inputsKey)}
                disabled={isPending}
                data-testid="connect-regenerate-command"
                className="inline-flex shrink-0 items-center gap-1.5 text-muted-foreground/70 transition-colors hover:text-foreground disabled:opacity-50"
              >
                <RotateCcw className="size-3" />
                Regenerate
              </UnstyledButton>
            </div>
          )}
        </div>
      </ConnectionSection>

      {showDesktopGatewayStep && (
        <ConnectStep
          variant="wizard"
          number={setupStep + 1}
          title="Enable your gateway in Claude Desktop"
          last
        >
          <ClaudeDesktopGatewaySteps gatewayName={oauthServerName} />
        </ConnectStep>
      )}

      {showOAuthStep && (
        <ConnectStep
          variant="wizard"
          number={setupStep + 1}
          title={FINISH_OAUTH_FLOW_TITLE}
          last
        >
          <div className="flex flex-col gap-3 text-sm text-muted-foreground">
            <p>
              The script only registers the gateway — the gateway grants tool
              access per user, so its tools stay unavailable until you sign in
              once and approve it for your account.
            </p>
            <ol className="list-decimal space-y-3 pl-5">
              <li className="space-y-2">
                <p>Open the MCP manager in Claude Code:</p>
                <TerminalBlock code="claude /mcp" />
              </li>
              <li>
                Select{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-[11px]">
                  {oauthServerName}
                </code>{" "}
                and start authentication. Claude Code opens your browser — sign
                in and approve the gateway.
              </li>
            </ol>
          </div>
        </ConnectStep>
      )}

      <CreateLlmProviderApiKeyDialog
        open={showAddProviderKey}
        onOpenChange={setShowAddProviderKey}
        title={`Add ${addKeyPhrase}`}
        description={providerKeyDialogDescription}
        defaultValues={
          provider && !providerIsPerUser
            ? { provider }
            : supportedProviders[0]
              ? { provider: supportedProviders[0] }
              : undefined
        }
        allowedProviders={supportedProviders}
        onSuccess={() => setShowAddProviderKey(false)}
      />
    </>
  );
}

// ===================================================================
// Internal pieces
// ===================================================================

/**
 * The Connect page's Claude Desktop band action: one installer download, or
 * the terminal command for a Desktop in third-party mode. The page around it
 * says what to do before and after.
 */
function DesktopDownload({
  installerUrl,
  command,
  pending,
  failed,
  expired,
  onRetry,
  onPrepare,
  onStarted,
  terminal,
  sizingCommand,
  gate,
}: {
  installerUrl: string | null;
  command: string | null;
  pending: boolean;
  failed: boolean;
  /** The shown setup's ticket has expired. */
  expired: boolean;
  onRetry: () => void;
  /** Prepare a new setup; a download follows when it was asked for. */
  onPrepare: () => void;
  onStarted?: () => void;
  /** Show the terminal command instead of the installer download. */
  terminal: boolean;
  /** A command as long as this setup's, to size the box before one exists. */
  sizingCommand: string;
  /** Why no installer can be made here; null when one can. */
  gate: string | null;
}) {
  const downloadLinkRef = useRef<HTMLAnchorElement>(null);
  const downloadOnReadyRef = useRef(false);
  const [downloadedUrl, setDownloadedUrl] = useState<string | null>(null);
  const { copied, copy } = useCopy();
  useEffect(() => {
    // Switching to the terminal command cancels a download still preparing.
    if (failed || terminal) downloadOnReadyRef.current = false;
    if (!installerUrl || !downloadOnReadyRef.current) return;
    // Only a download click starts a download; the terminal command prepares
    // setups too.
    downloadOnReadyRef.current = false;
    downloadLinkRef.current?.click();
  }, [installerUrl, failed, terminal]);

  if (gate)
    return <p className="mt-2 px-1 text-sm text-muted-foreground">{gate}</p>;
  if (terminal && command && !failed && !expired) {
    const shown = wrappedCommand(command);
    return (
      // The command box every agent uses.
      <SetupActionArea sizingCommand={shown}>
        <ScriptBlock
          command={shown}
          copied={copied}
          disabled={false}
          onCopy={async () => {
            if (await copy(shown)) onStarted?.();
          }}
          onSelectionCopy={onStarted}
          // Copy sits beside the short first line, so the lines below,
          // with the link, may use the full width.
          className="mt-0 pb-1.5 [&_pre]:pr-5 [&_pre]:[scrollbar-width:thin]"
        />
      </SetupActionArea>
    );
  }
  if (terminal)
    return (
      <SetupActionArea sizingCommand={wrappedCommand(sizingCommand)}>
        <SetupActionRow>
          {failed ? (
            <>
              <span role="alert" className="min-w-0 flex-1 truncate text-sm">
                Could not prepare the command.
              </span>
              <Button variant="outline" size="lg" onClick={onRetry}>
                <span>Try again</span>
              </Button>
            </>
          ) : expired ? (
            <>
              <TimerOff className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
                This command expired. Each command works for 15 minutes.
              </span>
              <Button
                size="lg"
                onClick={onRetry}
                className="h-12 rounded-xl px-6"
              >
                <RotateCcw />
                <span>Regenerate</span>
              </Button>
            </>
          ) : (
            <>
              <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
                Generating command…
              </span>
            </>
          )}
        </SetupActionRow>
      </SetupActionArea>
    );
  const downloaded = !!installerUrl && downloadedUrl === installerUrl;
  return (
    <SetupActionArea sizingCommand={wrappedCommand(sizingCommand)}>
      <SetupActionRow>
        <Download className="size-4 shrink-0 text-muted-foreground" />
        {failed ? (
          <span role="alert" className="min-w-0 flex-1 truncate text-sm">
            Could not prepare the installer.
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
            {pending
              ? "Preparing your installer"
              : downloaded && !expired
                ? "Downloaded. Install it within 15 minutes."
                : "Download an installer for this setup"}
          </span>
        )}
        {installerUrl && (
          // Each click downloads a new setup, through this link once it is ready.
          <a
            ref={downloadLinkRef}
            href={installerUrl}
            download
            hidden
            onClick={() => {
              setDownloadedUrl(installerUrl);
              onStarted?.();
            }}
          >
            Installer download
          </a>
        )}
        {failed ? (
          <Button
            variant="outline"
            size="lg"
            onClick={() => {
              downloadOnReadyRef.current = true;
              onPrepare();
            }}
          >
            <span>Try again</span>
          </Button>
        ) : (
          <Button
            size="lg"
            disabled={pending}
            onClick={() => {
              downloadOnReadyRef.current = true;
              onPrepare();
            }}
            className="h-12 rounded-xl px-6"
          >
            <Download />
            <span>
              {pending ? "Preparing installer" : "Download installer"}
            </span>
          </Button>
        )}
      </SetupActionRow>
    </SetupActionArea>
  );
}

/**
 * A command shaped like the server's Desktop setup command, for sizing: the
 * same origin, path and token length, before a setup exists.
 */
function desktopSizingCommand(
  baseUrl: string,
  platform: ConnectPlatformOption,
): string {
  // As the server builds it: the base URL without its /v1.
  const origin = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  const url = `'${origin}/api/connection-setups/script/archestra_con_${"x".repeat(32)}'`;
  return platform === "windows"
    ? `irm ${url} | iex`
    : `curl -fsSL ${url} | bash`;
}

/**
 * A setup command on two lines, broken at a shell continuation (a backtick
 * in PowerShell): the download command, then its link and the pipe. The link
 * starts a line of its own, and the pasted text stays one command.
 */
function wrappedCommand(command: string): string {
  const quote = command.indexOf(" '");
  if (quote < 0) return command;
  const fetch = command.slice(0, quote);
  const next = fetch.startsWith("irm") ? "`" : "\\";
  return `${fetch} ${next}\n  ${command.slice(quote + 1)}`;
}

/**
 * Shown in place of the command while a per-user provider (GitHub Copilot) is
 * selected and the person has no account for it yet. The accounts are
 * connected in the setup review, under the provider; this names that step.
 */
function PerUserConnectNotice({
  providerLabel,
  choose,
}: {
  providerLabel: string;
  /** Accounts exist, but the person must pick which one the setup uses. */
  choose: boolean;
}) {
  return (
    <p className="px-5 py-4 text-[13px] text-foreground">
      {choose
        ? `Choose the ${providerLabel} account in the setup review above to generate the command. Each organization's plan is billed for its own requests.`
        : `Connect a ${providerLabel} account in the setup review above to generate the command. It runs through your own personal virtual key, so your token never leaves the server.`}
    </p>
  );
}

/**
 * Step-3 gate for the virtual-key path when no provider key can back it. Mirrors
 * the per-user connect gate: instead of emitting a script that silently drops
 * the inference proxy, it names the blocker and offers the fix inline — add a
 * provider key, or switch the proxy to your provider key up in the review step.
 */
function ProviderKeyGate({
  reason,
  provider,
  addKeyPhrase,
  canAddKey,
  onAddKey,
}: {
  reason: string;
  /** The lone provider to brand the CTA with, or null when several are routed. */
  provider: SupportedProvider | null;
  /** e.g. "an OpenAI key" / "a provider key" — used in both the copy and button. */
  addKeyPhrase: string;
  canAddKey: boolean;
  onAddKey: () => void;
}) {
  return (
    <div className="flex flex-col gap-3 px-5 py-4">
      <p className="text-[13px] text-foreground">
        <span>{reason} </span>
        {canAddKey ? (
          <span>{`Setup connects without model routing until you add ${addKeyPhrase} to mint one from.`}</span>
        ) : (
          <span>{`Setup connects without model routing until an admin adds ${addKeyPhrase}.`}</span>
        )}
      </p>
      {canAddKey && (
        <div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={onAddKey}
            data-testid="connect-gate-add-provider-key"
          >
            {provider ? (
              <ProviderIcon provider={provider} size={16} />
            ) : (
              <KeyRound className="size-4" />
            )}
            <span>Add {addKeyPhrase}</span>
          </Button>
        </div>
      )}
    </div>
  );
}

/** Bold, underlined link to the underlying resource (gateway/proxy/skills). */
function ResourceLink({
  href,
  children,
}: {
  href: string;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      className="font-medium text-foreground underline decoration-muted-foreground/40 underline-offset-2 hover:decoration-foreground"
    >
      {children}
    </Link>
  );
}

const SKILL_NAME_PREVIEW_LIMIT = 6;

/** Names the skills the command will install, truncated past the limit. */
function SkillNamesLine({
  skills,
  total,
}: {
  skills: SkillName[];
  total: number;
}) {
  const shown = skills.slice(0, SKILL_NAME_PREVIEW_LIMIT);
  const more = total - shown.length;
  return (
    <p className="text-xs text-muted-foreground/80">
      {shown.map((s) => s.name).join(", ")}
      {more > 0 ? ` and ${more} more` : ""}
    </p>
  );
}

function PluginsDetail({
  plugins,
  incompatiblePlugins,
  clientId,
  platform,
}: {
  plugins: PluginListItem[];
  incompatiblePlugins: PluginListItem[];
  clientId: InstallerClientId;
  platform: ConnectPlatformOption;
}) {
  const shown = plugins.slice(0, SKILL_NAME_PREVIEW_LIMIT);
  const more = plugins.length - shown.length;
  return (
    <div className="grid gap-1 text-xs text-muted-foreground/80">
      {plugins.length > 0 && (
        <>
          <p>
            {shown.map((plugin) => plugin.displayName).join(", ")}
            {more > 0 ? ` and ${more} more` : ""}
          </p>
          {clientId === "codex" && (
            <p>After setup, open /hooks and approve each content hash.</p>
          )}
        </>
      )}
      {incompatiblePlugins.length > 0 && (
        <p>
          Not compatible with {platformLabels[platform]}:{" "}
          {incompatiblePlugins.map((plugin) => plugin.displayName).join(", ")}.
        </p>
      )}
    </div>
  );
}

/** Join names as a readable list: "A", "A and B", "A, B, and C". */
function formatList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

/** "a" or "an" for `word`, by its leading letter (good enough for brand names). */
function indefiniteArticle(word: string): string {
  return /^[aeiou]/i.test(word) ? "an" : "a";
}

function formatCount(count: number): string {
  return count.toLocaleString("en-US");
}

/** A backend message as a sentence: trimmed, ending in punctuation. */
function asSentence(message: string): string {
  const text = message.trim();
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** Label stacked above its control inside an inline editor. */
function EditorField({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid min-w-0 gap-1.5">
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** Same shape as the skills and plugins include checkboxes. */
function IncludeCheckbox({
  id,
  disabled,
  checked,
  onCheckedChange,
  children,
}: {
  id: string;
  disabled?: boolean;
  checked: boolean;
  onCheckedChange?: (checked: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <label className="flex items-center gap-2 text-sm font-medium" htmlFor={id}>
      <Checkbox
        id={id}
        disabled={disabled}
        checked={checked}
        onCheckedChange={(value) => onCheckedChange?.(value === true)}
      />
      {children}
    </label>
  );
}

function NothingToConnectPanel() {
  return (
    <div className="rounded-lg border border-dashed bg-muted/30 p-6 text-center text-sm text-muted-foreground">
      Nothing to connect yet. Create an{" "}
      <Link href="/mcp/gateways" className="underline hover:text-foreground">
        MCP gateway
      </Link>{" "}
      or set up the{" "}
      <Link href="/llm/proxy" className="underline hover:text-foreground">
        LLM Proxy
      </Link>{" "}
      first.
    </div>
  );
}

function ConnectionSection({
  compact,
  ...props
}: ComponentProps<typeof ConnectStep> & { compact: boolean }) {
  if (!compact) return <ConnectStep variant="wizard" {...props} />;
  return <section className="mb-6 max-w-2xl">{props.children}</section>;
}

const CURSOR_NO_KEYS_MESSAGE =
  "No provider keys are available for Cursor. Mark a provider key as primary, or ask an admin to choose Cursor's provider keys.";

// One toast at a time for a selection over a delivery limit; a newer problem
// replaces the older one instead of stacking.
const SETUP_LIMIT_TOAST_ID = "connect-setup-limit";

const NOTHING_TO_CONNECT_PROBLEM =
  "Everything is left out. Choose at least one thing to include.";
