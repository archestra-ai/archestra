"use client";

import { ClientIcon } from "@/app/connection/client-icon";
import { CONNECT_CLIENTS } from "@/app/connection/clients";
import {
  DEFAULT_VALUE,
  useConnectionSettings,
} from "@/app/settings/connection/_parts/use-connection-settings";
import { KitAgentSelect } from "@/components/kit-agent-select";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { Field, Input, Textarea } from "@/components/kit/field";
import { RowList } from "@/components/kit/row-list";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import { Skeleton } from "@/components/kit/skeleton";
import { Switch } from "@/components/kit/switch";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { cn } from "@/lib/utils/tailwind";
import {
  ReadOnlyNotice,
  SettingsFrame,
  SwitchRow,
  useCanEditOrgSettings,
} from "../_parts/settings-frame";
import { ConnectAgentsList } from "./_parts/connect-agents-list";

/**
 * The Connect page's settings: which agents it offers and in what order,
 * what it preselects, what else it offers, the base URLs it hands out and the
 * instructions connected agents get. One save bar for all.
 */
export default function NextConnectionSettingsPage() {
  usePageTitle("Connect page");
  const settings = useConnectionSettings();
  const canEdit = useCanEditOrgSettings();
  const locked = !canEdit || settings.updateMutation.isPending;
  const {
    organization,
    changes,
    runtimeHandoffEnabled,
    runtimeHandoffInstructions,
  } = settings;
  const problem =
    runtimeHandoffEnabled && !runtimeHandoffInstructions.trim()
      ? "Enter instructions, or turn them off."
      : null;
  const save = () => {
    if (!canEdit || problem || settings.updateMutation.isPending) return;
    settings.handleSave();
  };

  return (
    <SettingsFrame title="Connect page">
      {!organization ? (
        <SectionStack>
          <Skeleton className="h-64 w-full" />
          <Skeleton className="h-32 w-full" />
        </SectionStack>
      ) : (
        <>
          <UnsavedPageGuard changes={changes} onSave={save} />
          <SectionStack>
            {canEdit === false && <ReadOnlyNotice />}
            <Section title="Agents users can connect">
              <ConnectAgentsList
                clients={settings.clientsInOrder}
                shownClientIds={settings.shownClientIds}
                onShownClientIdsChange={settings.setShownClientIds}
                onOrderChange={settings.setClientOrder}
                clientFutureProviders={settings.clientFutureProviders}
                onClientFutureProvidersChange={(clientId, value) => {
                  settings.setClientFutureProviders((previous) => ({
                    ...previous,
                    [clientId]: value,
                  }));
                  if (value)
                    settings.setClientProviderKeys((previous) => ({
                      ...previous,
                      [clientId]: [],
                    }));
                }}
                clientProviderKeys={settings.clientProviderKeys}
                onClientKeysChange={(clientId, value) =>
                  settings.setClientProviderKeys((previous) => ({
                    ...previous,
                    [clientId]: value,
                  }))
                }
                providerApiKeys={settings.sharedProviderKeys}
                disabled={locked}
              />
            </Section>
            <Section title="Defaults">
              <Card className="@container">
                <div className="grid gap-4 @md:grid-cols-2">
                  <Field label="Client">
                    <Select
                      value={settings.defaultClientId ?? NONE}
                      onValueChange={(value) =>
                        settings.setDefaultClientId(
                          value === NONE ? null : value,
                        )
                      }
                      options={[
                        { value: NONE, label: "None preselected" },
                        ...CONNECT_CLIENTS.map((client) => ({
                          value: client.id,
                          label: client.label,
                          icon: <ClientIcon client={client} size={16} />,
                        })),
                      ]}
                      searchPlaceholder="Search clients"
                      disabled={locked}
                    />
                  </Field>
                  <Field label="MCP gateway">
                    <KitAgentSelect
                      aria-label="Default MCP gateway"
                      value={settings.gatewayId ?? DEFAULT_VALUE}
                      onValueChange={(value) =>
                        settings.setGatewayId(
                          value === DEFAULT_VALUE ? null : value,
                        )
                      }
                      filters={{
                        agentTypes: ["profile", "mcp_gateway"],
                        excludePersonalGateways: true,
                      }}
                      sentinel={{
                        value: DEFAULT_VALUE,
                        label: "Each user's personal gateway",
                      }}
                      searchPlaceholder="Search gateways"
                      emptyMessage="No matching gateways."
                      disabled={locked}
                    />
                  </Field>
                </div>
              </Card>
            </Section>
            <Section title="Also offered">
              <RowList>
                <SwitchRow
                  title="LLM Proxy"
                  description="Routing model calls through the LLM Proxy. Existing client configs keep working."
                  checked={settings.llmProxyEnabled}
                  onCheckedChange={settings.setLlmProxyEnabled}
                  disabled={locked}
                />
                <SwitchRow
                  title="Skills"
                  description="Installing shared skills. Existing installs keep working."
                  checked={settings.skillsEnabled}
                  onCheckedChange={settings.setSkillsEnabled}
                  disabled={locked}
                />
                <SwitchRow
                  title="Plugins"
                  description="Installing approved plugins. Existing installs keep working."
                  checked={settings.pluginsEnabled}
                  onCheckedChange={settings.setPluginsEnabled}
                  disabled={locked}
                />
              </RowList>
            </Section>
            {settings.envBaseUrls.length > 1 && (
              <BaseUrls settings={settings} disabled={locked} />
            )}
            <Section title="Instructions for connected agents">
              <RowList>
                <SwitchRow
                  title="Add to every connected agent's system prompt"
                  description="Supported agents get changes on next launch; others need setup again or a manual copy."
                  checked={runtimeHandoffEnabled}
                  onCheckedChange={settings.setRuntimeHandoffEnabled}
                  disabled={locked}
                />
              </RowList>
              {runtimeHandoffEnabled && (
                <Card className="space-y-2">
                  <Textarea
                    aria-label="Instructions for connected agents"
                    aria-invalid={!!problem}
                    value={runtimeHandoffInstructions}
                    onChange={(event) =>
                      settings.setRuntimeHandoffInstructions(event.target.value)
                    }
                    rows={4}
                    maxLength={20000}
                    disabled={locked}
                    className="font-mono"
                  />
                  <p className="flex justify-between gap-4 text-xs text-muted-foreground">
                    {problem ? (
                      <span className="text-danger">Enter instructions.</span>
                    ) : (
                      <span />
                    )}
                    <span className="tabular-nums">
                      {runtimeHandoffInstructions.length.toLocaleString()} /
                      20,000
                    </span>
                  </p>
                </Card>
              )}
            </Section>
            <Section title="Visibility">
              <RowList>
                <SwitchRow
                  title="Hide Connect page"
                  description="Takes Connect out of the sidebar and search for everyone. Existing connections keep working."
                  checked={settings.pageHidden}
                  onCheckedChange={settings.setPageHidden}
                  disabled={locked}
                />
              </RowList>
            </Section>
          </SectionStack>
          {canEdit && (
            <SaveBar
              changes={changes}
              problem={problem}
              saving={settings.updateMutation.isPending}
              onDiscard={settings.handleCancel}
              onSave={save}
            />
          )}
        </>
      )}
    </SettingsFrame>
  );
}

const NONE = "__none__";

/**
 * Every URL that reaches this deployment: what each is for, whether Connect
 * shows it, and which one it preselects.
 */
function BaseUrls({
  settings,
  disabled,
}: {
  settings: ReturnType<typeof useConnectionSettings>;
  disabled: boolean;
}) {
  return (
    <Section title="Base URLs">
      <Card className="divide-y p-0">
        {settings.envBaseUrls.map((url) => {
          const meta = settings.baseUrlMeta[url] ?? {
            description: "",
            isDefault: false,
            visible: true,
          };
          const isDefault = settings.currentDefaultUrl === url;
          return (
            <div key={url} className="space-y-2 px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate font-mono text-sm text-strong",
                    !meta.visible && "text-muted-foreground",
                  )}
                  title={url}
                >
                  {url}
                </span>
                {isDefault ? (
                  <Chip tone="muted">Preselected</Chip>
                ) : (
                  meta.visible &&
                  !disabled && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => settings.setDefaultBaseUrl(url)}
                    >
                      Preselect
                    </Button>
                  )
                )}
                <Switch
                  label="Shown"
                  checked={meta.visible}
                  onCheckedChange={(checked) =>
                    settings.setBaseUrlVisible(url, checked)
                  }
                  disabled={disabled}
                />
              </div>
              <Input
                aria-label={`What ${url} is for`}
                value={meta.description}
                onChange={(event) =>
                  settings.setBaseUrlDescription(url, event.target.value)
                }
                placeholder="When to use this URL (e.g. internal VPN only)"
                maxLength={500}
                disabled={disabled}
              />
            </div>
          );
        })}
      </Card>
    </Section>
  );
}
