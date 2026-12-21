"use client";

import { ExternalLink, ListChecks, LockKeyhole } from "lucide-react";
import { EnvironmentFoldersProgress } from "@/app/mcp/registry/_parts/environment-folders-dialog";
import { appaGitHost } from "@/app/openappa/_parts/appa-git-host";
import {
  type FinishSetupPieces,
  finishSetupSummary,
  openFinishSetup,
  useFinishSetupPieces,
} from "@/app/openappa/_parts/finish-setup-dialog";
import {
  githubPolicyFileUrl,
  useSyncFailureShown,
} from "@/app/openappa/_parts/github-managed-policy-notice";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { Notice } from "@/components/kit/notice";
import Link from "@/components/link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useAppaGithubSync } from "@/lib/openappa-github-sync.query";

/**
 * Where the Git sync that owns the policy stands, when it asks for
 * something: a setup that still waits (Finish setup), or a failed sync.
 * `healthy` also shows a sync that is fine, as a quiet notice that the
 * repository owns the policy. Under it, while it is open, the pull request
 * that brings the environments' folders in line, with its progress.
 */
export function SyncNotice({ healthy = false }: { healthy?: boolean }) {
  return (
    // Nothing to say leaves nothing on the page, not an empty row.
    <div className="flex flex-col gap-2 empty:hidden">
      <SyncStateNotice healthy={healthy} />
      <EnvironmentFoldersProgress variant="kit" />
    </div>
  );
}

function SyncStateNotice({ healthy }: { healthy: boolean }) {
  const { data } = useAppaGithubSync();
  const pieces = useFinishSetupPieces();
  const failed = useSyncFailureShown();
  const git = appaGitHost(data);
  const href = githubPolicyFileUrl(data, "blob");

  if (pieces && !failed) return <FinishSetupNotice pieces={pieces} />;
  if (!failed && !healthy) return null;

  const notice = (
    <Notice
      tone={failed ? "error" : "info"}
      icon={failed ? undefined : <LockKeyhole aria-hidden />}
      title={failed ? "Git sync failed" : `Managed in ${git.label}`}
      action={
        failed ? (
          <Button asChild>
            <Link href="/settings/guardrails">Sync settings</Link>
          </Button>
        ) : (
          href && <RepositoryButton href={href} label={git.repository} />
        )
      }
    >
      {failed
        ? `The ${git.repository} owns this policy, but its updates could not be synced.`
        : `The ${git.repository} owns this policy. Change its rules and batteries there.`}
    </Notice>
  );
  // A failed sync outranks the rest of the setup, but a permission the App
  // lacks, or its access to the repository, still needs its own notice.
  return failed && (pieces?.repositoryAccess || pieces?.permissions.length) ? (
    <div className="flex flex-col gap-2">
      <FinishSetupNotice pieces={pieces} />
      {notice}
    </div>
  ) : (
    notice
  );
}

/** "Managed in GitHub" as a chip linking to the policy file, while the sync is fine. */
export function SyncChip() {
  const { data } = useAppaGithubSync();
  const pieces = useFinishSetupPieces();
  const failed = useSyncFailureShown();
  if (pieces || failed) return null;
  const git = appaGitHost(data);
  const href = githubPolicyFileUrl(data, "blob");
  const chip = (
    <Chip icon={<LockKeyhole aria-hidden />}>{`Managed in ${git.label}`}</Chip>
  );
  return href ? (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      title={`The ${git.repository} owns this policy. Change it there.`}
    >
      {chip}
      <span className="sr-only">(opens in new tab)</span>
    </a>
  ) : (
    chip
  );
}

export function FinishSetupNotice({ pieces }: { pieces: FinishSetupPieces }) {
  const git = appaGitHost(useAppaGithubSync().data);
  const { data: canManage } = useHasPermissions({
    organizationSettings: ["update"],
  });
  return (
    <Notice
      tone="info"
      icon={<ListChecks aria-hidden />}
      title="Finish the Git sync setup"
      action={
        canManage && (
          <Button
            type="button"

            onClick={() => openFinishSetup(pieces)}
          >
            Finish setup
          </Button>
        )
      }
    >
      {finishSetupSummary(pieces, git.changeRequestShort)}
    </Notice>
  );
}

function RepositoryButton({ href, label }: { href: string; label: string }) {
  return (
    <Button asChild variant="ghost">
      <a href={href} target="_blank" rel="noopener noreferrer">
        <span>{`Open ${label}`}</span>
        <ExternalLink aria-hidden />
      </a>
    </Button>
  );
}
