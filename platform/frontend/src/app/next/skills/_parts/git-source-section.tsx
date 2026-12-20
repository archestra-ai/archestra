"use client";

import {
  GIT_PROVIDER_LABELS,
  gitHostFromUrl,
  gitWebUrls,
} from "@archestra/shared";
import { GitBranch, RefreshCw } from "lucide-react";
import { useState } from "react";
import type { SkillDetail } from "@/app/skills/_parts/github-sync-panel";
import { GitProviderLogo } from "@/components/git/git-setup-chrome";
import { gitRepositoryUrlWithRef } from "@/components/git/git-source";
import {
  GIT_SYNC_INTERVAL_LABELS,
  GitSourceEditDialog,
} from "@/components/git/git-source-edit-dialog";
import { Button } from "@/components/kit/button";
import { Card, CARD_ACTION_CLASS } from "@/components/kit/card";
import { ConfirmDialog } from "@/components/kit/dialog";
import { Notice } from "@/components/kit/notice";
import { Section } from "@/components/kit/section";
import { Tooltip } from "@/components/kit/tooltip";
import { useAppName } from "@/lib/hooks/use-app-name";
import { skillSourcePath } from "@/lib/skills/skill-source";
import { useUpdateSkillGithubSync } from "@/lib/skills/skill.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";

/**
 * Where a Git skill's content comes from. A synced skill shows its
 * repository, branch, folder and last sync, with Sync now, Edit source and
 * Stop syncing on hover; a one-time import says it is a copy.
 */
export function GitSourceSection({
  skill,
  sourceRepo,
  canEdit,
}: {
  skill: SkillDetail;
  sourceRepo: string | null;
  /** Edit source and Stop syncing change the skill. */
  canEdit: boolean;
}) {
  const appName = useAppName();
  const updateSync = useUpdateSkillGithubSync();
  const [editing, setEditing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const provider = skill.sourceProvider ?? "github";
  const providerLabel = GIT_PROVIDER_LABELS[provider];
  const repoPath = sourceRepo?.replace(/^https?:\/\/[^/]+\//, "") ?? null;
  const synced = skill.githubSyncInterval != null;

  if (!synced) {
    return (
      <Section title="Source">
        <Card className="flex gap-3 text-sm text-muted-foreground">
          <GitProviderLogo provider={provider} className="mt-0.5 shrink-0" />
          <p>
            <span>Imported from </span>
            {repoPath ? (
              <span className="font-mono text-foreground">{repoPath}</span>
            ) : (
              <span>{providerLabel}</span>
            )}
            <span>
              {" "}
              as a one-time copy. Saving changes here won't update the repo, and{" "}
              {appName} won't pull later changes from it.
            </span>
          </p>
        </Card>
      </Section>
    );
  }

  const folder = skillSourcePath(skill.sourceRef);
  const href = repoPath
    ? gitWebUrls({
        host: gitHostFromUrl({ provider, url: skill.sourceOrigin }),
        path: repoPath,
      }).tree(skill.githubSyncRef ?? "HEAD", folder)
    : undefined;
  const lastSynced = skill.lastSyncedAt
    ? `Synced ${formatRelativeTimeFromNow(skill.lastSyncedAt).toLowerCase()}`
    : "Not synced yet";
  const syncing = updateSync.isPending && !!updateSync.variables?.body.syncNow;
  const every =
    GIT_SYNC_INTERVAL_LABELS[skill.githubSyncInterval ?? "1d"].toLowerCase();

  return (
    <Section title="Source">
      <Card className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="flex min-w-0 items-center gap-2">
              <GitProviderLogo provider={provider} className="shrink-0" />
              {href ? (
                <a
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="truncate font-mono text-sm text-link underline-offset-4 hover:underline"
                >
                  {repoPath}
                </a>
              ) : (
                <span className="truncate font-mono text-sm text-foreground">
                  {repoPath ?? providerLabel}
                </span>
              )}
            </div>
            <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
              {skill.githubSyncRef && (
                <span className="inline-flex items-center gap-1 font-mono">
                  <GitBranch aria-hidden className="size-3.5" />
                  {skill.githubSyncRef}
                </span>
              )}
              {folder && (
                <span className="max-w-full truncate font-mono" title={folder}>
                  {folder}
                </span>
              )}
              <span>{lastSynced}</span>
            </p>
          </div>
          <div className={cn("flex flex-wrap gap-2", CARD_ACTION_CLASS)}>
            <Tooltip content={`Syncs ${every}. ${lastSynced}.`}>
              <Button
                type="button"
                size="sm"
                aria-disabled={syncing || undefined}
                onClick={() => {
                  if (syncing) return;
                  updateSync.mutate({ id: skill.id, body: { syncNow: true } });
                }}
              >
                <RefreshCw className={cn(syncing && "animate-spin")} />
                <span>{syncing ? "Syncing..." : "Sync now"}</span>
              </Button>
            </Tooltip>
            {canEdit && (
              <>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => setEditing(true)}
                >
                  Edit source
                </Button>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => setStopping(true)}
                >
                  Stop syncing
                </Button>
              </>
            )}
          </div>
        </div>
        {skill.lastSyncError && (
          <Notice tone="error" title="Could not sync skill">
            {skill.lastSyncError}
          </Notice>
        )}
        <p className="text-xs text-muted-foreground">
          Content is read-only here. Stop syncing to edit it in {appName}.
        </p>
      </Card>

      {editing && (
        <GitSourceEditDialog
          name={skill.name}
          current={{
            provider,
            origin: skill.sourceOrigin,
            repo: repoPath ?? "",
            ref: skill.githubSyncRef,
            subpath: folder,
            credentialId:
              skill.gitlabTokenId ??
              skill.githubAppConfigId ??
              skill.githubPatId,
            interval: skill.githubSyncInterval,
          }}
          withSubpath
          subpathPlaceholder="skills/my-skill"
          syncDescription="New commits replace the skill's content when they're pulled."
          saving={updateSync.isPending}
          onSave={async ({ auth, repository, interval }) => {
            // Only a moved source is fetched again; a new schedule alone is not.
            const moved =
              repository.path !== repoPath ||
              (repository.ref ?? null) !== (skill.githubSyncRef ?? null) ||
              repository.subpath !== folder ||
              (auth.gitlabTokenId ?? auth.githubAppConfigId ?? null) !==
                (skill.gitlabTokenId ?? skill.githubAppConfigId ?? null);
            const saved = await updateSync.mutateAsync({
              id: skill.id,
              body: {
                interval: interval ?? "1d",
                ...(moved && {
                  source: {
                    ...auth,
                    repoUrl: gitRepositoryUrlWithRef(repository),
                    skillPath: repository.subpath,
                  },
                }),
              },
            });
            return !!saved;
          }}
          onOpenChange={setEditing}
        />
      )}
      <ConfirmDialog
        open={stopping}
        onOpenChange={setStopping}
        title={`Stop syncing from ${providerLabel}?`}
        description={`"${skill.name}" keeps its current content, becomes editable in ${appName}, and no longer receives updates from ${repoPath ?? "the repository"}.`}
        isPending={updateSync.isPending && !syncing}
        confirmLabel="Stop syncing"
        pendingLabel="Stopping..."
        onConfirm={async () => {
          const result = await updateSync.mutateAsync({
            id: skill.id,
            body: { disconnect: true },
          });
          if (result) setStopping(false);
        }}
      />
    </Section>
  );
}
