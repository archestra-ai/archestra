"use client";

import { RotateCcw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  type ConnectionBaseUrl,
  resolveAdminDefaultBaseUrl,
  resolveCandidateBaseUrls,
} from "@/app/connection/connection-flow.utils";
import { OsLogos } from "@/app/connection/os-logos";
import {
  type ConnectPlatformOption,
  detectPlatform,
  platformLabels,
  toPlatformOption,
} from "@/app/connection/platform.utils";
import { resolvePluginInstallSelection } from "@/app/plugins/_parts/plugin-page-config";
import { Button } from "@/components/kit/button";
import { CodeBlock } from "@/components/kit/copy-button";
import { Dialog } from "@/components/kit/dialog";
import { Notice } from "@/components/kit/notice";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { Select } from "@/components/kit/select";
import { Step, Steps } from "@/components/kit/steps";
import config from "@/lib/config/config";
import {
  type CreateConnectionSetupResult,
  useCreateConnectionSetup,
} from "@/lib/connection-setup.query";
import { useOrganization } from "@/lib/organization.query";
import type { PluginDetail, PluginListItem } from "@/lib/plugins/plugin.query";
import { clientLabel } from "./plugin-marks";

type InstallablePlugin = Pick<
  PluginDetail | PluginListItem,
  "id" | "displayName" | "clientType" | "supportedPlatforms"
>;

/**
 * Installs one plugin, or several for one client: what will be installed
 * where, then a one-time setup command made for this reader's system. The
 * command is made as soon as the dialog opens; Regenerate makes a new one.
 */
export function PluginInstallDialog({
  plugins,
  open,
  onOpenChange,
}: {
  plugins: readonly InstallablePlugin[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const {
    data: organization,
    isPending: organizationPending,
    isFetchedAfterMount,
  } = useOrganization(open, { fresh: true });
  const pluginsOnConnectEnabled =
    isFetchedAfterMount && organization?.connectionPluginsEnabled === true;
  const pluginsOnConnectDisabled =
    isFetchedAfterMount && organization?.connectionPluginsEnabled === false;
  const { mutateAsync: createSetup, isPending: setupPending } =
    useCreateConnectionSetup();
  const compatibility = resolvePluginInstallSelection(plugins);
  const clientType = compatibility.clientType ?? "claude-code";
  // A Claude Desktop setup writes its whole profile (gateway, tools and
  // plugins together), so a setup of plugins alone would drop the rest.
  // Antigravity has no setup script: the program adds its plugins.
  const installsThroughConnect =
    clientType === "claude-desktop" || clientType === "antigravity";
  const pluginIdsKey = plugins.map((plugin) => plugin.id).join(",");
  const pluginIds = useMemo(
    () => pluginIdsKey.split(",").filter(Boolean),
    [pluginIdsKey],
  );
  const platformKey = compatibility.supportedPlatforms.join(",");
  const platforms = useMemo(
    () =>
      platformKey
        .split(",")
        .filter(Boolean)
        .map((platform) =>
          platform === "windows" ? "windows" : "macos",
        ) satisfies ConnectPlatformOption[],
    [platformKey],
  );
  const [platform, setPlatform] = useState<ConnectPlatformOption>(platforms[0]);
  const [platformDetected, setPlatformDetected] = useState(false);
  const [selectedBaseUrl, setSelectedBaseUrl] = useState<string | null>(null);
  const [result, setResult] = useState<CreateConnectionSetupResult | null>(
    null,
  );
  const [failed, setFailed] = useState(false);
  const connectionBaseUrls = organization?.connectionBaseUrls as
    | ConnectionBaseUrl[]
    | null
    | undefined;
  const baseUrls = useMemo(
    () =>
      resolveCandidateBaseUrls({
        externalProxyUrls: config.api.externalProxyUrls,
        internalProxyUrl: config.api.internalProxyUrl,
        metadata: connectionBaseUrls,
      }),
    [connectionBaseUrls],
  );
  const defaultBaseUrl =
    resolveAdminDefaultBaseUrl(connectionBaseUrls) ?? baseUrls[0];
  const baseUrl =
    selectedBaseUrl && baseUrls.includes(selectedBaseUrl)
      ? selectedBaseUrl
      : defaultBaseUrl;

  // The reader's own system, when the plugins run on it.
  useEffect(() => {
    const detected = toPlatformOption(detectPlatform());
    setPlatform(platforms.includes(detected) ? detected : platforms[0]);
    setPlatformDetected(true);
  }, [platforms]);

  const generate = useCallback(async () => {
    if (!baseUrl || !pluginsOnConnectEnabled || installsThroughConnect) return;
    setResult(null);
    setFailed(false);
    const created = await createSetup({
      clientId: clientType,
      platform,
      baseUrl,
      pluginIds,
    });
    setResult(created);
    setFailed(!created);
  }, [
    baseUrl,
    clientType,
    createSetup,
    installsThroughConnect,
    platform,
    pluginIds,
    pluginsOnConnectEnabled,
  ]);

  useEffect(() => {
    if (
      !open ||
      !platformDetected ||
      organizationPending ||
      !pluginsOnConnectEnabled ||
      !baseUrl
    ) {
      return;
    }
    void generate();
  }, [
    baseUrl,
    generate,
    open,
    organizationPending,
    platformDetected,
    pluginsOnConnectEnabled,
  ]);

  const one = plugins.length === 1;
  const name = one ? plugins[0]?.displayName : `${plugins.length} plugins`;
  const pending =
    organizationPending || !pluginsOnConnectEnabled || setupPending;

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={one ? `Install ${name}` : `Install ${plugins.length} plugins`}
      size="xl"
      footer={
        <Button type="button" onClick={() => onOpenChange(false)}>
          Close
        </Button>
      }
    >
      <Steps>
        <Step number={1} title="Check what gets installed">
          <RowList>
            <RowListItem
              title={`Install ${name} in ${clientLabel(clientType)}`}
              description={
                one
                  ? undefined
                  : plugins.map((plugin) => plugin.displayName).join(", ")
              }
            />
            <RowListItem
              title="Run on"
              trailing={
                platforms.length > 1 ? (
                  <Select
                    aria-label="Platform"
                    className="w-48"
                    value={platform}
                    onValueChange={(value) =>
                      setPlatform(value as ConnectPlatformOption)
                    }
                    options={platforms.map((option) => ({
                      value: option,
                      label: platformLabels[option],
                      icon: <OsLogos platform={option} />,
                    }))}
                  />
                ) : (
                  <span className="text-muted-foreground">
                    {platform ? platformLabels[platform] : "No platform"}
                  </span>
                )
              }
            />
            {baseUrls.length > 1 && (
              <RowListItem
                title="Endpoint"
                trailing={
                  <Select
                    aria-label="Endpoint"
                    className="w-64 max-w-full font-mono"
                    value={baseUrl}
                    onValueChange={setSelectedBaseUrl}
                    options={baseUrls.map((url) => ({
                      value: url,
                      label: url,
                    }))}
                  />
                }
              />
            )}
          </RowList>
        </Step>
        {pluginsOnConnectDisabled ? (
          <Step number={2} title="Plugin setup is off">
            <Notice tone="info">
              Plugins on Connect is turned off for this organization. Plugins
              already installed keep working.
            </Notice>
          </Step>
        ) : clientType === "antigravity" ? (
          <Step number={2} title="Connect Antigravity">
            <div className="flex flex-col gap-2">
              <CodeBlock
                code="archestra connect antigravity"
                label="connect command"
              />
              <p className="text-xs text-muted-foreground">
                Antigravity gets every plugin you can use when it connects. If
                it is connected already, run the command again to add new ones.
              </p>
            </div>
          </Step>
        ) : installsThroughConnect ? (
          <Step
            number={2}
            title="Claude Desktop gets its plugins with its setup"
          >
            <p className="text-sm text-muted-foreground">
              Claude Desktop's setup installs its approved plugins together with
              its gateway and tools, so a setup of plugins alone would drop the
              rest. That setup isn't available yet.
            </p>
          </Step>
        ) : (
          <Step number={2} title="Run the setup command">
            <div className="flex flex-col gap-2">
              <output className="sr-only" aria-live="polite">
                {failed
                  ? "Couldn't make the setup command"
                  : result
                    ? "Setup command ready"
                    : "Making the setup command"}
              </output>
              <CodeBlock
                code={result?.command ?? ""}
                label="setup command"
                pending={pending || (!result && !failed)}
                error={failed ? "Couldn't make the setup command." : null}
                onRetry={() => void generate()}
              />
              <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                <p className="min-w-0 flex-1 text-xs text-muted-foreground">
                  The command downloads a one-time setup script that expires in
                  15 minutes and runs it with{" "}
                  {platform === "windows" ? "PowerShell" : "Bash"}. It installs
                  only {one ? "this plugin" : "these plugins"} and leaves proxy
                  and MCP settings as they are.
                </p>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() => void generate()}
                >
                  <RotateCcw aria-hidden />
                  Regenerate
                </Button>
              </div>
            </div>
          </Step>
        )}
      </Steps>
    </Dialog>
  );
}
