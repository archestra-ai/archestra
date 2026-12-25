"use client";

import { GIT_PROVIDER_LABELS } from "@archestra/shared";
import { OsLogos } from "@/app/connection/os-logos";
import { PluginClientIcon } from "@/app/plugins/_parts/plugin-client-icon";
import { CLIENT_LABELS } from "@/app/plugins/_parts/plugin-page-config";
import { pluginRepository } from "@/app/plugins/_parts/plugin-source-icon";
import { GitProviderLogo } from "@/components/git/git-setup-chrome";
import { PlainButton } from "@/components/kit/button";
import { Tooltip } from "@/components/kit/tooltip";
import type { PluginListItem } from "@/lib/plugins/plugin.query";
import { repositoryLabel } from "@/lib/skills/skill-source";
import { formatDate, formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { platformsLabel } from "./plugin-list-model";

/** The clients a plugin can be for, in the order the filter lists them. */
export const PLUGIN_CLIENTS = [
  "claude-code",
  "claude-desktop",
  "codex",
  "copilot-cli",
  "cursor",
  "antigravity",
] as const;

export function clientLabel(clientType: string) {
  return CLIENT_LABELS[clientType] ?? clientType;
}

/** The client's mark and name, on one line. */
export function PluginClientName({ clientType }: { clientType: string }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <PluginClientIcon clientType={clientType} />
      <span className="truncate whitespace-nowrap">
        {clientLabel(clientType)}
      </span>
    </span>
  );
}

/** The operating systems a plugin installs on, as their marks. */
export function PluginPlatformMarks({
  platforms,
}: {
  platforms: readonly ("posix" | "windows")[];
}) {
  const label = platformsLabel(platforms);
  return (
    <span
      role="img"
      aria-label={`Supported platforms: ${label || "none"}`}
      title={label}
      className="flex shrink-0 items-center gap-2 text-muted-foreground [&_svg]:size-3.5"
    >
      {platforms.includes("posix") && <OsLogos platform="macos" />}
      {platforms.includes("windows") && <OsLogos platform="windows" />}
    </span>
  );
}

type SourcePlugin = Pick<
  PluginListItem,
  | "sourceKind"
  | "sourceRepo"
  | "sourceMarketplaceRepo"
  | "sourceProvider"
  | "sourceOrigin"
  | "githubSyncInterval"
  | "lastSyncedAt"
  | "pendingSourceSha"
  | "fileCount"
  | "updatedAt"
>;

/**
 * Where an imported plugin comes from: the host's mark, which explains the
 * sync on hover or focus, and the repository. "Written here" for a plugin
 * made in the app.
 */
export function PluginSourceCell({ plugin }: { plugin: SourcePlugin }) {
  if (plugin.sourceKind !== "github") {
    return <span className="text-muted-foreground">Written here</span>;
  }
  const repo = pluginRepository(plugin);
  const host = GIT_PROVIDER_LABELS[plugin.sourceProvider ?? "github"];
  const hasUpdate = !!plugin.pendingSourceSha;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <Tooltip
        content={
          <span className="flex flex-col gap-2">
            {repo && (
              <span className="font-medium break-all">
                {repositoryLabel(repo)}
              </span>
            )}
            <span>
              {plugin.githubSyncInterval
                ? `${SYNC_LABELS[plugin.githubSyncInterval]} from ${host}. New commits wait for review.`
                : `Imported from ${host}. Updates are checked when asked.`}{" "}
              Last checked{" "}
              {formatRelativeTimeFromNow(plugin.lastSyncedAt, {
                neverLabel: "not yet",
              }).toLowerCase()}
              .
            </span>
            {hasUpdate && (
              <span className="font-medium text-warning">
                An update is waiting for review on the plugin's page.
              </span>
            )}
            <span>
              {plugin.fileCount} {plugin.fileCount === 1 ? "file" : "files"},
              updated{" "}
              {formatDate({ date: plugin.updatedAt, dateFormat: "PPp" })}
            </span>
          </span>
        }
      >
        <PlainButton
          aria-label={
            hasUpdate
              ? `${host} source, update available`
              : `${host} source details`
          }
          onClick={(event) => event.stopPropagation()}
          className={cn(
            "flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
            hasUpdate && "text-warning-icon",
          )}
        >
          <GitProviderLogo
            provider={plugin.sourceProvider ?? "github"}
            size={14}
          />
        </PlainButton>
      </Tooltip>
      {repo && (
        <span className="truncate whitespace-nowrap text-muted-foreground">
          {repositoryLabel(repo)}
        </span>
      )}
    </span>
  );
}

const SYNC_LABELS: Record<string, string> = {
  "15m": "Synced every 15 minutes",
  "1h": "Synced every hour",
  "1d": "Synced once a day",
};
