"use client";

import type { ReactNode } from "react";
import { ClientIcon } from "@/app/connection/client-icon";
import { CONNECT_CLIENTS } from "@/app/connection/clients";
import { AgentSelector } from "@/components/agent-selector";
import { CodeText } from "@/components/code-text";
import { WithPermissions } from "@/components/roles/with-permissions";
import {
  SettingsBlock,
  SettingsSaveBar,
  SettingsSectionStack,
} from "@/components/settings/settings-block";
import { InlineNotice } from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { SingleSelectCombobox } from "@/components/ui/single-select-combobox";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { AvailableAgentsList } from "./available-agents-list";
import {
  DEFAULT_VALUE,
  NO_DEFAULT_URL,
  useConnectionSettings,
} from "./use-connection-settings";

export function ConnectionSettingsForm() {
  const {
    pageHidden,
    setPageHidden,
    gatewayId,
    setGatewayId,
    defaultClientId,
    setDefaultClientId,
    shownClientIds,
    setShownClientIds,
    setClientOrder,
    baseUrlMeta,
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
    envBaseUrls,
    updateMutation,
    clientsInOrder,
    hasChanges,
    handleSave,
    handleCancel,
    setBaseUrlDescription,
    setBaseUrlVisible,
    setDefaultBaseUrl,
    currentDefaultUrl,
    gatewayItems,
    sharedProviderKeys,
  } = useConnectionSettings();
  return (
    <WithPermissions
      permissions={{ organizationSettings: ["update"] }}
      noPermissionHandle="tooltip"
    >
      {({ hasPermission }) => {
        const locked = updateMutation.isPending || !hasPermission;
        return (
          <>
            <SettingsSectionStack>
              <SettingRow
                title="Hide Connect page"
                description="Hide Connect from the sidebar and search for everyone. Existing connections keep working."
              >
                <Switch
                  aria-label="Hide Connect page"
                  checked={pageHidden}
                  onCheckedChange={setPageHidden}
                  disabled={locked}
                />
              </SettingRow>

              <SettingRow
                title="Default client"
                description="Pre-selected client tile."
              >
                <SingleSelectCombobox
                  className="w-60"
                  value={defaultClientId ?? "none"}
                  onChange={(value) =>
                    setDefaultClientId(value === "none" ? null : value)
                  }
                  options={[
                    { value: "none", label: "Not selected" },
                    ...CONNECT_CLIENTS.map((c) => ({
                      value: c.id,
                      label: c.label,
                      icon: <ClientIcon client={c} size={18} />,
                    })),
                  ]}
                  searchPlaceholder="Search clients…"
                  disabled={locked}
                />
              </SettingRow>

              <SettingRow
                title="Default MCP Gateway"
                description="Pre-selected for everyone; users can still switch."
              >
                <AgentSelector
                  mode="single"
                  flat
                  className="w-60"
                  agents={gatewayItems}
                  remote={{
                    filters: {
                      agentTypes: ["profile", "mcp_gateway"],
                      excludePersonalGateways: true,
                    },
                  }}
                  value={gatewayId ?? DEFAULT_VALUE}
                  onValueChange={(value) =>
                    setGatewayId(value === DEFAULT_VALUE ? null : value)
                  }
                  sentinelOption={{
                    value: DEFAULT_VALUE,
                    label: "Each user personal",
                  }}
                  searchPlaceholder="Search gateways…"
                  disabled={locked}
                />
              </SettingRow>

              <SettingRow
                title="LLM Proxy on Connect"
                description="Offer routing through the LLM Proxy. Existing client configs keep working."
              >
                <Switch
                  checked={llmProxyEnabled}
                  onCheckedChange={setLlmProxyEnabled}
                  disabled={locked}
                  aria-label="Offer the LLM Proxy on the Connect page"
                />
              </SettingRow>

              <SettingRow
                title="Skills on Connect"
                description="Offer installing shared skills. Existing installs keep working."
              >
                <Switch
                  checked={skillsEnabled}
                  onCheckedChange={setSkillsEnabled}
                  disabled={locked}
                  aria-label="Offer skills on the Connect page"
                />
              </SettingRow>

              <SettingRow
                title="Plugins on Connect"
                description="Offer installing approved plugins. Existing installs keep working."
              >
                <Switch
                  checked={pluginsEnabled}
                  onCheckedChange={setPluginsEnabled}
                  disabled={locked}
                  aria-label="Offer plugins on the Connect page"
                />
              </SettingRow>

              <SettingSection
                title="Agents users can connect"
                description="Pick which agents show on the Connect page and drag to set their order. Click one to choose the model keys it uses."
              >
                <AvailableAgentsList
                  clients={clientsInOrder}
                  shownClientIds={shownClientIds}
                  onShownClientIdsChange={setShownClientIds}
                  onOrderChange={setClientOrder}
                  clientFutureProviders={clientFutureProviders}
                  onClientFutureProvidersChange={(clientId, value) => {
                    setClientFutureProviders((previous) => ({
                      ...previous,
                      [clientId]: value,
                    }));
                    if (value)
                      setClientProviderKeys((previous) => ({
                        ...previous,
                        [clientId]: [],
                      }));
                  }}
                  clientProviderKeys={clientProviderKeys}
                  onClientKeysChange={(clientId, value) =>
                    setClientProviderKeys((prev) => ({
                      ...prev,
                      [clientId]: value,
                    }))
                  }
                  providerApiKeys={sharedProviderKeys}
                  disabled={locked}
                />
              </SettingSection>

              {envBaseUrls.length > 1 && (
                <SettingSection
                  title="Connection base URLs"
                  description={
                    <>
                      Every URL from{" "}
                      <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11.5px]">
                        ARCHESTRA_API_BASE_URL
                      </code>{" "}
                      can reach this deployment. Describe each one, hide it, or
                      mark it as the pre-selected default.
                    </>
                  }
                >
                  <RadioGroup
                    value={currentDefaultUrl ?? NO_DEFAULT_URL}
                    onValueChange={setDefaultBaseUrl}
                    disabled={locked}
                    className="gap-2.5"
                  >
                    {envBaseUrls.map((url) => {
                      const meta = baseUrlMeta[url] ?? {
                        description: "",
                        isDefault: false,
                        visible: true,
                      };
                      const inputId = `base-url-desc-${url}`;
                      const visibleId = `base-url-visible-${url}`;
                      return (
                        <div
                          key={url}
                          className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-3 rounded-lg border bg-card/40 p-3 transition-colors data-[default=true]:border-primary/60 data-[default=true]:bg-primary/[0.04] data-[hidden=true]:opacity-60"
                          data-default={meta.isDefault}
                          data-hidden={!meta.visible}
                        >
                          <RadioGroupItem
                            value={url}
                            id={`base-url-default-${url}`}
                            aria-label={`Make ${url} the default`}
                            disabled={!meta.visible || locked}
                            className="mt-1"
                          />
                          <div className="min-w-0 space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <CodeText className="block min-w-0 max-w-full truncate text-[12.5px]">
                                {url}
                              </CodeText>
                              <Label
                                htmlFor={visibleId}
                                className="flex shrink-0 items-center gap-2 text-[11.5px] font-medium text-muted-foreground"
                              >
                                <Switch
                                  id={visibleId}
                                  checked={meta.visible}
                                  onCheckedChange={(checked) =>
                                    setBaseUrlVisible(url, checked)
                                  }
                                  disabled={locked}
                                />
                                Show on Connect page
                              </Label>
                            </div>
                            <Input
                              id={inputId}
                              aria-label="URL description"
                              value={meta.description}
                              onChange={(e) =>
                                setBaseUrlDescription(url, e.target.value)
                              }
                              placeholder="Describe when to use this URL (e.g. internal VPN only)"
                              maxLength={500}
                              disabled={locked}
                              className="text-sm"
                            />
                          </div>
                        </div>
                      );
                    })}
                  </RadioGroup>
                </SettingSection>
              )}

              <SettingsBlock
                title="Instructions for connected agents"
                description="Added to the system prompt of every agent users connect from the Connect page."
                control={
                  <Switch
                    checked={runtimeHandoffEnabled}
                    onCheckedChange={setRuntimeHandoffEnabled}
                    disabled={locked}
                    aria-label="Enable instructions for connected agents"
                  />
                }
              >
                <div className="space-y-2">
                  <Textarea
                    aria-label="Instructions for connected agents"
                    value={runtimeHandoffInstructions}
                    onChange={(event) =>
                      setRuntimeHandoffInstructions(event.target.value)
                    }
                    rows={2}
                    maxLength={20000}
                    disabled={locked || !runtimeHandoffEnabled}
                    className="font-mono text-xs leading-relaxed"
                  />
                  <div className="flex justify-between gap-4 text-xs text-muted-foreground">
                    <span>
                      Supported agents receive updates on next launch; other
                      clients need setup or manual copying.
                    </span>
                    <span className="shrink-0 tabular-nums">
                      {runtimeHandoffInstructions.length.toLocaleString()} /
                      20,000
                    </span>
                  </div>
                  {runtimeHandoffEnabled &&
                    !runtimeHandoffInstructions.trim() && (
                      <InlineNotice variant="error">
                        Enter instructions.
                      </InlineNotice>
                    )}
                </div>
              </SettingsBlock>
            </SettingsSectionStack>
            <SettingsSaveBar
              hasChanges={hasChanges}
              isSaving={updateMutation.isPending}
              permissions={{ organizationSettings: ["update"] }}
              onSave={handleSave}
              onCancel={handleCancel}
            />
          </>
        );
      }}
    </WithPermissions>
  );
}

// ===================================================================
// Internal pieces
// ===================================================================

/**
 * One compact setting whose control sits beside its label.
 */
function SettingRow({
  title,
  description,
  children,
}: {
  title: ReactNode;
  description: string;
  children: ReactNode;
}) {
  return (
    <SettingsBlock title={title} description={description} control={children} />
  );
}

/** One compact setting whose control needs the full width below its header. */
function SettingSection({
  title,
  description,
  children,
}: {
  title: string;
  description: ReactNode;
  children: ReactNode;
}) {
  return (
    <SettingsBlock title={title} description={description} control={null}>
      {children}
    </SettingsBlock>
  );
}
