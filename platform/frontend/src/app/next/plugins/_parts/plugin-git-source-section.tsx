"use client";

import {
  GIT_PROVIDER_LABELS,
  gitHostFromUrl,
  gitWebUrls,
} from "@archestra/shared";
import { GitBranch, GitPullRequestArrow, RefreshCw } from "lucide-react";
import { useState } from "react";
import { pluginGitAuthentication } from "@/app/plugins/_parts/plugin-draft";
import { GitProviderLogo } from "@/components/git/git-setup-chrome";
import {
  GIT_SYNC_INTERVAL_LABELS,
  GitSourceEditDialog,
} from "@/components/git/git-source-edit-dialog";
import { Button } from "@/components/kit/button";
import { CARD_ACTION_CLASS, Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { Notice } from "@/components/kit/notice";
import { Section } from "@/components/kit/section";
import { Tooltip } from "@/components/kit/tooltip";
import Link from "@/components/link";
import {
  type PluginDetail,
  useTriggerPluginGithubSync,
  useUpdatePlugin,
} from "@/lib/plugins/plugin.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";

/**
 * Where a Git plugin's files come from: the repository (a link to the
 * folder at its branch), when it was last synced, Sync now, and Edit source.
 * An update waiting for review and the last sync error show under it. It
 * comes first on the page: it is why the files can't be edited here.
 */
export function PluginGitSourceSection({
  plugin,
  canEdit,
  onReview,
}: {
  plugin: PluginDetail;
  canEdit: boolean;
  /** Opens the review of a waiting update. */
  onReview: () => void;
}) {
  const check = useTriggerPluginGithubSync(plugin.id);
  const update = useUpdatePlugin(plugin.id);
  const [editing, setEditing] = useState(false);
  const provider = plugin.sourceProvider ?? "github";
  const host = GIT_PROVIDER_LABELS[provider];
  const repo = repoPath(plugin.sourceRepo) ?? host;
  const ref = plugin.githubSyncRef ?? plugin.sourceRef;
  const href = plugin.sourceRepo
    ? gitWebUrls({
        host: gitHostFromUrl({ provider, url: plugin.sourceOrigin }),
        path: repo,
      }).tree(ref ?? "HEAD", plugin.sourceSubdir ?? "")
    : undefined;
  const synced = plugin.lastSyncedAt
    ? `Synced ${formatRelativeTimeFromNow(plugin.lastSyncedAt).toLowerCase()}`
    : "Not synced yet";
  const cadence = plugin.githubSyncInterval
    ? `Checks ${GIT_SYNC_INTERVAL_LABELS[plugin.githubSyncInterval].toLowerCase()}`
    : "Checks only when asked";

  return (
    <Section title="Source">
      <Card className="flex flex-col gap-4">
        <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <div className="flex min-w-0 items-center gap-2 text-sm">
              <GitProviderLogo provider={provider} size={16} />
              {href ? (
                <Link
                  href={href}
                  target="_blank"
                  rel="noreferrer"
                  className="truncate font-mono text-link underline-offset-4 hover:underline"
                >
                  {repo}
                </Link>
              ) : (
                <span className="truncate font-mono text-strong">{repo}</span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {ref && (
                <Chip icon={<GitBranch aria-hidden />}>
                  <span className="font-mono">{ref}</span>
                </Chip>
              )}
              {plugin.sourceSubdir && (
                <Chip>
                  <span className="font-mono" title={plugin.sourceSubdir}>
                    {plugin.sourceSubdir}
                  </span>
                </Chip>
              )}
              <Chip>{synced}</Chip>
            </div>
          </div>
          {canEdit && (
            <div className="flex shrink-0 items-center gap-2">
              <Tooltip content={`${cadence}. ${synced}.`}>
                <Button
                  type="button"
                  variant="ghost"
                  aria-disabled={check.isPending || undefined}
                  className={cn(!check.isPending && CARD_ACTION_CLASS)}
                  onClick={() => {
                    if (!check.isPending) check.mutate();
                  }}
                >
                  <RefreshCw
                    aria-hidden
                    className={check.isPending ? "animate-spin" : undefined}
                  />
                  Sync now
                </Button>
              </Tooltip>
              <Button
                type="button"
                className={CARD_ACTION_CLASS}
                onClick={() => setEditing(true)}
              >
                Edit source
              </Button>
            </div>
          )}
        </div>
        {plugin.pendingSourceSha && (
          <Notice
            tone="info"
            icon={<GitPullRequestArrow aria-hidden />}
            title="Update ready for review"
            action={
              canEdit && (
                <Button type="button" size="sm" onClick={onReview}>
                  Review
                </Button>
              )
            }
          >
            Nothing changes until you approve it.
          </Notice>
        )}
        {plugin.lastSyncError && (
          <Notice tone="error" title="Couldn't check for updates">
            {plugin.lastSyncError}
          </Notice>
        )}
        <p className="text-xs text-muted-foreground">
          Files are read-only here. New commits wait for your review.
        </p>
      </Card>
      {editing && (
        <GitSourceEditDialog
          name={plugin.displayName}
          current={{
            provider,
            origin: plugin.sourceOrigin,
            repo,
            ref: plugin.githubSyncRef ?? plugin.sourceRef,
            subpath: "",
            credentialId:
              plugin.gitlabTokenId ??
              plugin.githubAppConfigId ??
              plugin.githubPatId,
            interval: plugin.githubSyncInterval,
          }}
          allowManual
          syncDescription="New commits wait for your review."
          saving={update.isPending}
          onSave={async ({ auth, repository, interval }) => {
            const credential = credentialValue(plugin);
            const next = auth.gitlabTokenId
              ? `gitlab_token:${auth.gitlabTokenId}`
              : auth.githubAppConfigId
                ? `github_app:${auth.githubAppConfigId}`
                : "";
            const saved = await update
              .mutateAsync({
                githubSource: {
                  repoUrl: repository.repoUrl,
                  ref: repository.ref,
                  syncInterval: interval,
                  ...(next !== credential && {
                    authentication: pluginGitAuthentication(next),
                  }),
                },
              })
              .catch(() => null);
            return !!saved;
          }}
          onOpenChange={setEditing}
        />
      )}
    </Section>
  );
}

function repoPath(sourceRepo: string | null) {
  return sourceRepo?.replace(/^https?:\/\/[^/]+\//, "") ?? null;
}

function credentialValue(plugin: PluginDetail) {
  return plugin.githubAppConfigId
    ? `github_app:${plugin.githubAppConfigId}`
    : plugin.gitlabTokenId
      ? `gitlab_token:${plugin.gitlabTokenId}`
      : plugin.githubPatId
        ? `pat:${plugin.githubPatId}`
        : "";
}
