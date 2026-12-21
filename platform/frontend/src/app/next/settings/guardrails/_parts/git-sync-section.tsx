"use client";

import {
  type archestraApiTypes,
  DocsPage,
  getDocsUrl,
  type gitWebUrls,
} from "@archestra/shared";
import { Clock, ExternalLink, GitBranch, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { EnvironmentFoldersProgress } from "@/app/mcp/registry/_parts/environment-folders-dialog";
import { FinishSetupNotice } from "@/app/next/openappa/_parts/sync-notice";
import {
  appaGitHost,
  isAccessRefusal,
  UNEXPLAINED_REFUSAL,
} from "@/app/openappa/_parts/appa-git-host";
import {
  hostLink,
  OpenAppaSourceForm,
  policyFolderOf,
  RepositoryState,
  type Source,
  setupState,
  useShownFailures,
} from "@/app/openappa/_parts/appa-github-sync-panel";
import {
  FinishSetupHost,
  useFinishSetupPieces,
} from "@/app/openappa/_parts/finish-setup-dialog";
import {
  DEFAULT_SYNC_INTERVAL,
  GithubSyncSetupDialog,
  SYNC_INTERVAL_LABELS,
} from "@/app/openappa/_parts/github-sync-setup-dialog";
import { SelfServiceSetupDialog } from "@/app/openappa/_parts/self-service-setup-dialog";
import { GitProviderLogo } from "@/components/git/git-setup-chrome";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import { Section } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { getVisibleDocsUrl } from "@/lib/docs/docs";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import {
  useAppaGithubSync,
  useAppaGithubSyncing,
  useAppaRepositoryProtection,
  useUpdateAppaGithubSync,
} from "@/lib/openappa-github-sync.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";

type SyncData = archestraApiTypes.GetAppaGithubSyncResponses["200"];

/**
 * Where the policy lives: the repository it syncs both ways with, how it
 * stands, and the way to set it up, edit it or stop it. The setup and edit
 * flows are the Git sync dialogs; this draws the summary with the kit.
 */
export function GitSyncSection() {
  const query = useAppaGithubSync();
  const update = useUpdateAppaGithubSync();
  const syncing = useAppaGithubSyncing();
  const { data: canManage } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const pieces = useFinishSetupPieces();
  const { syncError, refusalHeld } = useShownFailures(
    query.data?.source,
    pieces,
  );
  const [editing, setEditing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  // The guardrails agent links here with ?setup=github-sync rather than
  // setting sync up in chat. Open setup once, when it can start, and drop the
  // parameter so a reload doesn't reopen it.
  const router = useRouter();
  const pathname = usePathname();
  const setupRequested = useSearchParams().get("setup") === "github-sync";
  const canStartSetup =
    !!query.data?.enabled && !query.data.source?.repo && canManage === true;
  useEffect(() => {
    if (!setupRequested || !query.data || canManage === undefined) return;
    if (canStartSetup) setCreating(true);
    router.replace(pathname, { scroll: false });
  }, [setupRequested, canStartSetup, canManage, query.data, router, pathname]);

  if (query.isPending)
    return (
      <Section title="Git sync">
        <Skeleton className="h-24 w-full" />
      </Section>
    );
  if (query.isError || !query.data)
    return (
      <Section title="Git sync">
        <LoadError
          variant="inline"
          title="Couldn't load Git sync"
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </Section>
    );

  const data = query.data;
  const { source, enabled, hasPolicy } = data;
  const git = appaGitHost(data);
  const connected = !!source?.interval;
  const status = !enabled ? (
    <Chip tone="muted" dot="hollow">
      Disabled
    </Chip>
  ) : source?.lastSyncError ? (
    <Chip tone="destructive">Sync failed</Chip>
  ) : connected && source?.setupPullRequestNumber ? (
    <Chip tone="info" dot>
      {`Waiting for setup ${git.changeRequestShort}`}
    </Chip>
  ) : connected ? (
    <Chip tone="success" dot>
      Connected
    </Chip>
  ) : hasPolicy && source?.repo ? (
    <Chip tone="warning" dot>
      Sync stopped
    </Chip>
  ) : null;

  const body = !enabled ? (
    <Card>
      <p className="text-sm text-muted-foreground">
        Ask your administrator to enable APPA on the server to connect a policy
        repository.
      </p>
    </Card>
  ) : // A row can exist for its declaration flags alone, with no source on it.
  source?.repo && source.path ? (
    <SourceCard
      data={data}
      source={source as Source & { repo: string; path: string }}
      canManage={canManage === true}
      syncError={syncError}
      refusalHeld={refusalHeld}
      pieces={pieces}
      syncing={syncing}
      onSync={() => update.mutate({ action: "sync" })}
      onEdit={() => setEditing(true)}
      onStop={() => setDisconnecting(true)}
    />
  ) : null;

  return (
    <>
      {body || !canManage ? (
        <Section title="Git sync" aside={status}>
          {body ?? (
            <Card>
              <p className="text-sm text-muted-foreground">
                Ask an administrator to connect a policy repository.
              </p>
            </Card>
          )}
        </Section>
      ) : (
        // Not set up: one line until it's used.
        <Section
          title="Git sync"
          aside={status}
          open={false}
          action="Set up Git sync"
          onOpen={() => setCreating(true)}
        />
      )}
      {editing &&
        // App- and GitLab-token-backed sources edit in the setup flow, filled
        // in; a PAT or a public source keeps the plain form, which the flow
        // does not offer.
        ((source?.githubAppConfigId || source?.gitlabTokenId) &&
        source.repo &&
        source.path ? (
          <GithubSyncSetupDialog
            onOpenChange={setEditing}
            editing={{
              provider: source.gitlabTokenId ? "gitlab" : "github",
              credentialId: (source.gitlabTokenId ??
                source.githubAppConfigId) as string,
              repo: source.repo,
              ref: source.ref,
              path: source.path,
              interval: source.interval ?? DEFAULT_SYNC_INTERVAL,
              validationDirectory: data.validationDirectory,
              webUrl: data.githubWebUrl,
              selfService: source.selfService,
              selfServiceDirectory: source.selfServiceDirectory,
              selfServiceAutoMerge: source.selfServiceAutoMerge,
            }}
          />
        ) : (
          <OpenAppaSourceForm source={source} onOpenChange={setEditing} />
        ))}
      {creating && <GithubSyncSetupDialog onOpenChange={setCreating} />}
      <ConfirmDialog
        open={disconnecting}
        onOpenChange={setDisconnecting}
        title="Stop policy sync?"
        description="The last accepted policy stays active. Automatic updates stop until you reconnect."
        confirmLabel="Stop syncing"
        pendingLabel="Stopping…"
        isPending={update.isPending}
        onConfirm={async () => {
          await update.mutateAsync({ action: "disconnect" });
          setDisconnecting(false);
        }}
      />
      {/* The card stays when its notice goes, so the wizard lives here. */}
      <FinishSetupHost />
    </>
  );
}

// ===

/** The synced repository: its facts, its actions, and what it asks for. */
function SourceCard({
  data,
  source,
  canManage,
  syncError,
  refusalHeld,
  pieces,
  syncing,
  onSync,
  onEdit,
  onStop,
}: {
  data: SyncData;
  source: Source & { repo: string; path: string };
  canManage: boolean;
  syncError: string | null;
  refusalHeld: boolean;
  pieces: ReturnType<typeof useFinishSetupPieces>;
  syncing: boolean;
  onSync: () => void;
  onEdit: () => void;
  onStop: () => void;
}) {
  const git = appaGitHost(data);
  const urls = git.urls(source.repo);
  const connected = !!source.interval;
  const lastChecked = source.lastSyncedAt
    ? `Last checked ${formatRelativeTimeFromNow(source.lastSyncedAt).toLowerCase()}`
    : source.interval
      ? "Waiting for the first sync"
      : "Automatic updates stopped";
  const fileHref = `${data.githubWebUrl}/${source.repo}${git.provider === "gitlab" ? "/-" : ""}/blob/${encodeURIComponent(source.ref ?? "HEAD")}/${source.path.split("/").map(encodeURIComponent).join("/")}`;
  const filesRefused =
    !!source.githubAppConfigId && isAccessRefusal(data.templateFiles?.detail);
  const filesWarning =
    connected &&
    // GitHub refusing the App for a permission it lacks is the Finish setup
    // notice's to say; a refusal nothing explains shows in plain words, once.
    ((data.templateFiles?.state === "unavailable" &&
      !(filesRefused && (refusalHeld || syncError === UNEXPLAINED_REFUSAL))) ||
      // An access token has no App to grant it Workflows: what it lacks
      // shows here, not as a Finish setup step.
      (!source.githubAppConfigId &&
        (data.templateFiles?.state === "needs_permission" ||
          !!data.templateFiles?.withheld?.length)));
  const footer = data.hasPolicy
    ? connected
      ? "Conversations already running keep the policy they started with."
      : "Automatic updates are stopped. Your last synced policy stays active."
    : `The current policy stays active until a valid ${git.label} policy is accepted.`;
  return (
    <div className="flex flex-col gap-3">
      {connected && pieces && <FinishSetupNotice pieces={pieces} />}
      {connected && <EnvironmentFoldersProgress variant="kit" />}
      {syncError && (
        <Notice tone="error" title="Could not sync policy">
          {syncError}
        </Notice>
      )}
      {filesWarning && (
        <Notice
          tone="warning"
          title={
            data.templateFiles?.state === "unavailable"
              ? "Repository files could not be checked"
              : "Repository files could not be updated"
          }
        >
          {(filesRefused ? UNEXPLAINED_REFUSAL : data.templateFiles?.detail) ??
            "Try again at the next sync."}
        </Notice>
      )}
      {connected && data.environmentFolders?.state === "unavailable" && (
        <Notice tone="warning" title="Environment folders could not be updated">
          {data.environmentFolders.detail ?? "Try again at the next sync."}
        </Notice>
      )}
      <Card className="space-y-4 @container">
        <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
          <div className="flex min-w-0 flex-[1_1_16rem] items-start gap-3">
            <GitProviderLogo
              provider={git.provider}
              size={16}
              className="mt-0.5 shrink-0 text-muted-foreground"
            />
            <div className="min-w-0 flex-1 space-y-2">
              <a
                href={fileHref}
                target="_blank"
                rel="noreferrer"
                className="flex min-w-0 items-center gap-2 text-sm font-medium text-strong hover:underline"
              >
                <Truncate>{source.repo}</Truncate>
                <ExternalLink
                  aria-hidden
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
              </a>
              <div
                className="flex flex-wrap items-center gap-2"
                aria-live="polite"
              >
                <Chip icon={<GitBranch aria-hidden />}>
                  {source.ref || "Default branch"}
                </Chip>
                {/* The repository link opens the policy file: only a file
                    kept elsewhere than appa.toml at the root is named. */}
                {source.path !== "appa.toml" && (
                  <Chip>
                    <span className="font-mono">{source.path}</span>
                  </Chip>
                )}
                {source.sourceCommit ? (
                  <Tooltip content={lastChecked}>
                    <a
                      href={urls.commit(source.sourceCommit)}
                      target="_blank"
                      rel="noreferrer"
                      className="rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                    >
                      <Chip>
                        <span className="font-mono">
                          {source.sourceCommit.slice(0, 7)}
                        </span>
                      </Chip>
                    </a>
                  </Tooltip>
                ) : (
                  <Chip>{lastChecked}</Chip>
                )}
                {source.interval && (
                  <Chip icon={<Clock aria-hidden />}>
                    {SYNC_INTERVAL_LABELS[source.interval]}
                  </Chip>
                )}
              </div>
            </div>
          </div>
          {canManage && (
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {connected && (
                <Tooltip
                  content={`Checks ${SYNC_INTERVAL_LABELS[source.interval ?? DEFAULT_SYNC_INTERVAL].toLowerCase()}. ${lastChecked}.`}
                >
                  <Button type="button" disabled={syncing} onClick={onSync}>
                    <RefreshCw
                      aria-hidden
                      className={syncing ? "animate-spin" : undefined}
                    />
                    <span>{syncing ? "Syncing…" : "Sync now"}</span>
                  </Button>
                </Tooltip>
              )}
              <Button type="button" onClick={onEdit}>
                {connected ? "Edit" : `Reconnect ${git.label}`}
              </Button>
              {connected && (
                <Button type="button" variant="ghost" onClick={onStop}>
                  Stop syncing
                </Button>
              )}
            </div>
          )}
        </div>
        {connected &&
          !source.setupPullRequestNumber &&
          source.githubAppConfigId && (
            <p className="text-sm text-muted-foreground">
              {data.autoMerge.enabled
                ? "Admitted Guardrails pull requests merge automatically."
                : "Guardrails pull requests have to be merged manually."}
              {data.autoMerge.environment && (
                <span>
                  {" "}
                  Set with{" "}
                  <code className="font-mono">
                    {data.autoMerge.environment.variable}
                  </code>
                  .
                </span>
              )}
            </p>
          )}
        <p className="text-xs text-muted-foreground">{footer}</p>
      </Card>
      {connected && !source.setupPullRequestNumber && (
        <SelfServiceCard
          source={source}
          urls={urls}
          selfService={data.selfService}
          canManage={canManage}
        />
      )}
    </div>
  );
}

/**
 * MCP Guardrails Self-Service: whether each MCP server's editors change its
 * own rules through pull requests, and where their files go. Needs the
 * policy repository connected through a GitHub App. Once on, Edit on the
 * source changes or turns it off.
 */
function SelfServiceCard({
  source,
  urls,
  selfService,
  canManage,
}: {
  source: Source;
  urls: ReturnType<typeof gitWebUrls> | null;
  selfService: SyncData["selfService"];
  canManage: boolean;
}) {
  const eligible = !!source.githubAppConfigId;
  const [setup, setSetup] = useState(false);
  const protection = useAppaRepositoryProtection(selfService.enabled);
  const data = selfService.enabled ? (protection.data ?? null) : null;
  const state = setupState(data);
  const status = !selfService.enabled ? (
    <Chip tone="muted" dot="hollow">
      Off
    </Chip>
  ) : state === "unfinished" ? (
    <Chip tone="info" dot>
      Ready to enable
    </Chip>
  ) : state === "unread" ? null : (
    <Chip tone="success" dot>
      On
    </Chip>
  );
  const policyPath = source.path ?? "appa.toml";
  const folderUrl =
    data?.include.state === "included"
      ? urls?.tree(
          source.ref ?? "HEAD",
          policyFolderOf(policyPath, selfService.directory),
        )
      : null;
  const docsHref = getVisibleDocsUrl(
    getDocsUrl(
      DocsPage.PlatformAiToolGuardrailsGitSync,
      "mcp-guardrails-self-service",
    ),
  );
  return (
    <Card className="space-y-3">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0 flex-[1_1_16rem] space-y-1">
          <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-strong">
            <span>MCP Guardrails Self-Service</span>
            {status}
          </p>
          <p className="text-sm text-muted-foreground">
            {eligible
              ? "Lets MCP owners manage their MCPs' Guardrails."
              : "Connect the policy repository through a GitHub App so MCP owners can manage MCP Guardrails."}
            {docsHref && (
              <>
                {" "}
                <a
                  href={docsHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-link hover:underline"
                >
                  Learn more
                </a>
              </>
            )}
          </p>
        </div>
        {!selfService.environment &&
          !selfService.enabled &&
          canManage &&
          eligible && (
            <Button
              type="button"
              className="shrink-0"
              onClick={() => setSetup(true)}
            >
              Enable
            </Button>
          )}
      </div>
      {selfService.environment && (
        <p className="text-xs text-muted-foreground">
          Set by{" "}
          <code className="font-mono">{selfService.environment.variable}</code>.
        </p>
      )}
      {selfService.enabled && (
        <p className="text-sm text-muted-foreground">
          Each MCP server policy file goes to{" "}
          {folderUrl ? (
            hostLink(folderUrl, `${selfService.directory}/`)
          ) : (
            <span className="font-medium text-strong">
              {selfService.directory}/
            </span>
          )}
          .
        </p>
      )}
      {selfService.leftoverRule && (
        <p className="text-sm text-muted-foreground">
          {hostLink(selfService.leftoverRule.url, "Ruleset")} still requires the{" "}
          {hostLink(
            getVisibleDocsUrl(
              getDocsUrl(DocsPage.PlatformAiToolGuardrailsGitSync),
            ),
            "guardrails check",
          )}
          .
        </p>
      )}
      {data && (
        <RepositoryState
          data={data}
          state={state}
          policyPath={policyPath}
          branchUrl={urls?.tree(source.ref ?? "HEAD") ?? null}
        />
      )}
      {setup && (
        <SelfServiceSetupDialog
          open
          onOpenChange={setSetup}
          policyPath={policyPath}
          directory={selfService.directory}
          alreadyOn={selfService.enabled}
        />
      )}
    </Card>
  );
}
