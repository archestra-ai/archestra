"use client";

import {
  defaultRuntimeHandoffInstructions,
  providerRequiresPerUserCredential,
  resolveRuntimeHandoffInstructions,
} from "@archestra/shared";
import { INSTALLER_CLIENT_IDS } from "@archestra/shared/connection-setup";
import { useEffect, useMemo, useState } from "react";
import { CONNECT_CLIENTS, orderedClients } from "@/app/connection/clients";
import {
  applyDefaultBaseUrl,
  applyVisibility,
  buildBaseUrlMeta,
  collapseBaseUrlMeta,
  resolveDefaultBaseUrl,
} from "@/app/connection/connection-base-urls.utils";
import { useAgentOptionsByIds } from "@/lib/agent-options.query";
import config from "@/lib/config/config";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import {
  useOrganization,
  useUpdateConnectionSettings,
} from "@/lib/organization.query";
import type { ClientProviderKeys } from "./available-agents-list";

export const DEFAULT_VALUE = "__default__";
// "Any client" is always visible on the connection page; admins cannot hide it.
const FILTERABLE_CLIENTS = CONNECT_CLIENTS.filter((c) => c.id !== "generic");
const ALL_CLIENT_IDS = FILTERABLE_CLIENTS.map((c) => c.id);
const DEFAULT_CLIENT_ORDER = [
  ...INSTALLER_CLIENT_IDS,
  ...FILTERABLE_CLIENTS.filter(
    (client) => !INSTALLER_CLIENT_IDS.some((id) => id === client.id),
  )
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((client) => client.id),
];
export const NO_DEFAULT_URL = "__none__";

/**
 * The Connect page's settings as edited: every value, what is saved, what
 * changed (`changes`, by section) and how to save or put them back. Shared
 * by the old settings form and the `/next` page, which draw it differently.
 */
export function useConnectionSettings() {
  const { data: organization } = useOrganization();
  const appName = useAppName();
  const defaultInstructions = defaultRuntimeHandoffInstructions(appName);

  const [pageHidden, setPageHidden] = useState(false);
  const [gatewayId, setGatewayId] = useState<string | null>(null);
  const { data: mcpGateways } = useAgentOptionsByIds({
    ids: gatewayId ? [gatewayId] : [],
    filters: { agentTypes: ["profile", "mcp_gateway"] },
  });
  const [defaultClientId, setDefaultClientId] = useState<string | null>(null);
  // UI stores the set of visible clients/providers; null in DB = show all.
  const [shownClientIds, setShownClientIds] =
    useState<string[]>(ALL_CLIENT_IDS);
  const [clientOrder, setClientOrder] =
    useState<string[]>(DEFAULT_CLIENT_ORDER);
  const [baseUrlMeta, setBaseUrlMeta] = useState<
    Record<
      string,
      { description: string; isDefault: boolean; visible: boolean }
    >
  >({});
  // client → provider API keys its setup command's virtual key maps to
  const [clientFutureProviders, setClientFutureProviders] = useState<
    Record<string, boolean>
  >({});
  const [clientProviderKeys, setClientProviderKeys] =
    useState<ClientProviderKeys>({});
  const [skillsEnabled, setSkillsEnabled] = useState(true);
  const [llmProxyEnabled, setLlmProxyEnabled] = useState(true);
  const [pluginsEnabled, setPluginsEnabled] = useState(true);
  const [runtimeHandoffEnabled, setRuntimeHandoffEnabled] = useState(true);
  const [runtimeHandoffInstructions, setRuntimeHandoffInstructions] =
    useState(defaultInstructions);
  const { data: providerApiKeys } = useLlmProviderApiKeys();

  // Env-configured candidate URLs the admin can curate. Keep order stable so
  // the UI mirrors what end users see in the dropdowns elsewhere.
  const envBaseUrls = useMemo(() => config.api.externalProxyUrls, []);

  useEffect(() => {
    if (!organization) return;
    setPageHidden(organization.connectionPageHidden ?? false);
    setGatewayId(organization.connectionDefaultMcpGatewayId ?? null);
    setDefaultClientId(organization.connectionDefaultClientId ?? null);
    setShownClientIds(organization.connectionShownClientIds ?? ALL_CLIENT_IDS);
    setClientOrder(
      orderedClients(organization.connectionClientOrder ?? DEFAULT_CLIENT_ORDER)
        .filter((c) => c.id !== "generic")
        .map((c) => c.id),
    );
    setBaseUrlMeta(buildBaseUrlMeta(organization.connectionBaseUrls ?? null));
    setClientProviderKeys(organization.connectionClientProviderKeys ?? {});
    setClientFutureProviders(
      organization.connectionClientFutureProviders ?? {},
    );
    setSkillsEnabled(organization.connectionSkillsEnabled);
    setLlmProxyEnabled(organization.connectionLlmProxyEnabled);
    setPluginsEnabled(organization.connectionPluginsEnabled);
    setRuntimeHandoffEnabled(
      organization.connectionRuntimeHandoffEnabled ?? true,
    );
    setRuntimeHandoffInstructions(
      resolveRuntimeHandoffInstructions({
        stored: organization.connectionRuntimeHandoffInstructions,
        appName,
      }),
    );
  }, [organization, appName]);

  const updateMutation = useUpdateConnectionSettings(
    "Connection settings updated",
    "Failed to update connection settings",
  );

  const serverPageHidden = organization?.connectionPageHidden ?? false;
  const serverGatewayId = organization?.connectionDefaultMcpGatewayId ?? null;
  const serverDefaultClientId = organization?.connectionDefaultClientId ?? null;
  const serverShownClients = (
    organization?.connectionShownClientIds ?? ALL_CLIENT_IDS
  )
    .slice()
    .sort();
  const serverClientOrder = orderedClients(
    organization?.connectionClientOrder ?? DEFAULT_CLIENT_ORDER,
  )
    .filter((c) => c.id !== "generic")
    .map((c) => c.id);
  const clientsInOrder = orderedClients(clientOrder).filter(
    (c) => c.id !== "generic",
  );
  const selectedClientOrder = clientsInOrder
    .filter((c) => shownClientIds.includes(c.id))
    .map((c) => c.id);
  const clientOrderDirty =
    JSON.stringify(selectedClientOrder) !==
    JSON.stringify(
      serverClientOrder.filter((id) => serverShownClients.includes(id)),
    );
  const serverBaseUrlMeta = useMemo(
    () => buildBaseUrlMeta(organization?.connectionBaseUrls ?? null),
    [organization?.connectionBaseUrls],
  );

  const baseUrlsDirty = useMemo(
    () =>
      envBaseUrls.some((url) => {
        const cur = baseUrlMeta[url];
        const prev = serverBaseUrlMeta[url];
        return (
          (cur?.description ?? "") !== (prev?.description ?? "") ||
          (cur?.isDefault ?? false) !== (prev?.isDefault ?? false) ||
          (cur?.visible ?? true) !== (prev?.visible ?? true)
        );
      }),
    [baseUrlMeta, serverBaseUrlMeta, envBaseUrls],
  );

  const serverClientProviderKeys: ClientProviderKeys =
    organization?.connectionClientProviderKeys ?? {};

  const serverSkillsEnabled = organization?.connectionSkillsEnabled ?? true;
  const serverLlmProxyEnabled = organization?.connectionLlmProxyEnabled ?? true;
  const serverPluginsEnabled = organization?.connectionPluginsEnabled ?? true;
  const serverRuntimeHandoffEnabled =
    organization?.connectionRuntimeHandoffEnabled ?? true;
  const serverRuntimeHandoffInstructions = resolveRuntimeHandoffInstructions({
    stored: organization?.connectionRuntimeHandoffInstructions,
    appName,
  });

  const hasChanges =
    pageHidden !== serverPageHidden ||
    JSON.stringify(clientFutureProviders) !==
      JSON.stringify(organization?.connectionClientFutureProviders ?? {}) ||
    JSON.stringify(withoutEmptyClients(clientProviderKeys)) !==
      JSON.stringify(withoutEmptyClients(serverClientProviderKeys)) ||
    gatewayId !== serverGatewayId ||
    defaultClientId !== serverDefaultClientId ||
    JSON.stringify([...shownClientIds].sort()) !==
      JSON.stringify(serverShownClients) ||
    clientOrderDirty ||
    skillsEnabled !== serverSkillsEnabled ||
    llmProxyEnabled !== serverLlmProxyEnabled ||
    runtimeHandoffEnabled !== serverRuntimeHandoffEnabled ||
    runtimeHandoffInstructions !== serverRuntimeHandoffInstructions ||
    pluginsEnabled !== serverPluginsEnabled ||
    baseUrlsDirty;

  // Collapse "all selected" back to null so future clients/providers are
  // visible by default (null = show all).
  const collapseIfAll = <T>(selected: T[], all: readonly T[]): T[] | null =>
    selected.length === all.length && all.every((v) => selected.includes(v))
      ? null
      : selected;

  const handleSave = () => {
    if (runtimeHandoffEnabled && !runtimeHandoffInstructions.trim()) return;
    updateMutation.mutate({
      ...(pageHidden !== serverPageHidden
        ? { connectionPageHidden: pageHidden }
        : {}),
      connectionDefaultMcpGatewayId: gatewayId,
      connectionDefaultClientId: defaultClientId,
      connectionRuntimeHandoffEnabled: runtimeHandoffEnabled,
      connectionRuntimeHandoffInstructions:
        !runtimeHandoffInstructions.trim() ||
        runtimeHandoffInstructions.trim() === defaultInstructions
          ? null
          : runtimeHandoffInstructions.trim(),
      connectionShownClientIds: collapseIfAll(shownClientIds, ALL_CLIENT_IDS),
      ...(clientOrderDirty
        ? { connectionClientOrder: selectedClientOrder }
        : {}),
      connectionBaseUrls: collapseBaseUrlMeta(envBaseUrls, baseUrlMeta),
      connectionClientFutureProviders: clientFutureProviders,
      connectionClientProviderKeys: withoutEmptyClients(clientProviderKeys),
      ...(skillsEnabled !== serverSkillsEnabled
        ? { connectionSkillsEnabled: skillsEnabled }
        : {}),
      ...(llmProxyEnabled !== serverLlmProxyEnabled
        ? { connectionLlmProxyEnabled: llmProxyEnabled }
        : {}),
      ...(pluginsEnabled !== serverPluginsEnabled
        ? { connectionPluginsEnabled: pluginsEnabled }
        : {}),
    });
  };

  const handleCancel = () => {
    setPageHidden(serverPageHidden);
    setGatewayId(serverGatewayId);
    setDefaultClientId(serverDefaultClientId);
    setShownClientIds(serverShownClients);
    setClientOrder(serverClientOrder);
    setBaseUrlMeta(serverBaseUrlMeta);
    setClientProviderKeys(serverClientProviderKeys);
    setSkillsEnabled(serverSkillsEnabled);
    setLlmProxyEnabled(serverLlmProxyEnabled);
    setPluginsEnabled(serverPluginsEnabled);
    setRuntimeHandoffEnabled(serverRuntimeHandoffEnabled);
    setRuntimeHandoffInstructions(serverRuntimeHandoffInstructions);
  };

  const setBaseUrlDescription = (url: string, description: string) =>
    setBaseUrlMeta((prev) => ({
      ...prev,
      [url]: {
        ...(prev[url] ?? { isDefault: false, description: "", visible: true }),
        description,
      },
    }));

  const setBaseUrlVisible = (url: string, visible: boolean) =>
    setBaseUrlMeta((prev) => applyVisibility(prev, url, visible));

  const setDefaultBaseUrl = (selected: string) =>
    setBaseUrlMeta((prev) => applyDefaultBaseUrl(envBaseUrls, prev, selected));

  const currentDefaultUrl = resolveDefaultBaseUrl(envBaseUrls, baseUrlMeta);

  // One member's personal gateway is no default for everyone; the sentinel
  // already offers each user their own. A saved one stays listed until
  // replaced, so the selector can still name it.
  const gatewayItems = (mcpGateways ?? []).filter(
    (gateway) => !gateway.isPersonalGateway || gateway.id === gatewayId,
  );

  // Per-user providers (GitHub Copilot) can't be mapped: each user connects
  // their own account at setup time, and the backend rejects such a mapping.
  const sharedProviderKeys = useMemo(
    () =>
      (providerApiKeys ?? []).filter(
        (key) => !providerRequiresPerUserCredential(key.provider),
      ),
    [providerApiKeys],
  );

  const changes = [
    pageHidden !== serverPageHidden && "Visibility",
    (gatewayId !== serverGatewayId ||
      defaultClientId !== serverDefaultClientId) &&
      "Defaults",
    (JSON.stringify([...shownClientIds].sort()) !==
      JSON.stringify(serverShownClients) ||
      clientOrderDirty ||
      JSON.stringify(clientFutureProviders) !==
        JSON.stringify(organization?.connectionClientFutureProviders ?? {}) ||
      JSON.stringify(withoutEmptyClients(clientProviderKeys)) !==
        JSON.stringify(withoutEmptyClients(serverClientProviderKeys))) &&
      "Agents",
    (skillsEnabled !== serverSkillsEnabled ||
      llmProxyEnabled !== serverLlmProxyEnabled ||
      pluginsEnabled !== serverPluginsEnabled) &&
      "Also offered",
    baseUrlsDirty && "Base URLs",
    (runtimeHandoffEnabled !== serverRuntimeHandoffEnabled ||
      runtimeHandoffInstructions !== serverRuntimeHandoffInstructions) &&
      "Instructions",
  ].filter((change): change is string => !!change);

  return {
    organization,
    appName,
    defaultInstructions,
    pageHidden,
    setPageHidden,
    gatewayId,
    setGatewayId,
    mcpGateways,
    defaultClientId,
    setDefaultClientId,
    shownClientIds,
    setShownClientIds,
    clientOrder,
    setClientOrder,
    baseUrlMeta,
    setBaseUrlMeta,
    clientFutureProviders,
    setClientFutureProviders,
    clientProviderKeys,
    setClientProviderKeys,
    skillsEnabled,
    setSkillsEnabled,
    llmProxyEnabled,
    setLlmProxyEnabled,
    pluginsEnabled,
    setPluginsEnabled,
    runtimeHandoffEnabled,
    setRuntimeHandoffEnabled,
    runtimeHandoffInstructions,
    setRuntimeHandoffInstructions,
    providerApiKeys,
    envBaseUrls,
    updateMutation,
    serverPageHidden,
    serverGatewayId,
    serverDefaultClientId,
    serverShownClients,
    serverClientOrder,
    clientsInOrder,
    selectedClientOrder,
    clientOrderDirty,
    serverBaseUrlMeta,
    baseUrlsDirty,
    serverClientProviderKeys,
    serverSkillsEnabled,
    serverLlmProxyEnabled,
    serverPluginsEnabled,
    serverRuntimeHandoffEnabled,
    serverRuntimeHandoffInstructions,
    hasChanges,
    collapseIfAll,
    handleSave,
    handleCancel,
    setBaseUrlDescription,
    setBaseUrlVisible,
    setDefaultBaseUrl,
    currentDefaultUrl,
    gatewayItems,
    sharedProviderKeys,
    changes,
  };
}

/** Drop clients left with no keys, so they read as unset. */
function withoutEmptyClients(
  keys: ClientProviderKeys,
): ClientProviderKeys | null {
  const set = Object.entries(keys).filter(
    ([, mappings]) => mappings && mappings.length > 0,
  );
  return set.length > 0 ? Object.fromEntries(set) : null;
}
