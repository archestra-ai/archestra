"use client";

import {
  ArrowRight,
  CircleCheck,
  CircleDashed,
  CirclePause,
  CircleX,
  ClipboardCheck,
  Github,
  LoaderCircle,
  MessageCircle,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import Link from "@/components/link";
import { OpenAppaAlertIcon } from "@/components/openappa-icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { InlineNotice } from "@/components/ui/inline-notice";
import { Skeleton } from "@/components/ui/skeleton";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useAppaGithubSync } from "@/lib/openappa-github-sync.query";
import {
  useOpenAppaPolicyTestRuns,
  useOpenAppaPolicyTests,
} from "@/lib/openappa-policy-tests.query";
import { useOpenAppaYellsSummary } from "@/lib/openappa-yells.query";
import { formatDate, formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { GithubSyncSetupDialog } from "./github-sync-setup-dialog";
import { OpenAppaChatButton } from "./openappa-chat-button";
import { STOPPED_SYNC_AUDIT_HREF, stoppedSyncText } from "./stopped-sync";
import {
  ValidationRunChart,
  ValidationRunChartPlaceholder,
} from "./validation-run-chart";
import {
  validationRunBars,
  validationRunStatus,
  validationSuiteSummary,
  validationSummaryText,
} from "./validation-run-history";
import { ValidationStatusBadge } from "./validation-status-badge";

/** Where the policy syncs from, the latest validation run, and the unresolved yells. */
export function OverviewStatusCards() {
  const { data: canReadSettings } = useHasPermissions({
    organizationSettings: ["read"],
  });
  const { data: canReadPolicy } = useHasPermissions({
    guardrailsPolicy: ["read"],
  });
  const { data: canReadYells } = useHasPermissions({
    guardrailsLog: ["read"],
  });
  if (!canReadSettings && !canReadPolicy && !canReadYells) return null;
  return (
    <section aria-labelledby="overview-policy-health" className="space-y-3">
      <div className="space-y-1">
        <h2 id="overview-policy-health" className="text-base font-semibold">
          Policy health
        </h2>
        <p className="text-sm text-muted-foreground">
          Where your policy syncs from, how its validations ran, and what agents
          reported.
        </p>
      </div>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {canReadSettings && <GithubSyncCard />}
        {canReadPolicy && <ValidationCard />}
        {canReadYells && <YellsCard />}
      </div>
    </section>
  );
}

// =============================================================================
// Internal components
// =============================================================================

function GithubSyncCard() {
  const sync = useAppaGithubSync();
  const { data: canManage } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const appName = useAppName();
  const [creating, setCreating] = useState(false);
  const source = sync.data?.source ?? null;
  const connected = Boolean(source?.interval);
  const failed = source?.lastSyncError;
  // A repository that is saved but no longer pulled: someone stopped the sync.
  const stopped = !connected && !failed && Boolean(source?.repo);
  const { data: canReadAudit } = useHasPermissions({ auditLog: ["read"] });
  return (
    <>
      <StatusCard
        icon={<Github />}
        title="GitHub sync"
        status={
          !sync.data ? null : failed ? (
            <Status failed>Sync failed</Status>
          ) : connected && source?.setupPullRequestNumber ? (
            <Badge variant="outline">
              <LoaderCircle className="animate-spin text-muted-foreground" />
              <span>Awaiting initial merge</span>
            </Badge>
          ) : connected ? (
            <Status done>Connected</Status>
          ) : !sync.data.enabled ? (
            <Status>Not available</Status>
          ) : stopped ? (
            <Status stopped>Sync stopped</Status>
          ) : (
            <Status>Not connected</Status>
          )
        }
        description={
          connected && source?.setupPullRequestNumber ? (
            <span>
              Merge the initial policy pull request to finish setup. Your
              current policy stays active until it merges.{" "}
              <span aria-live="polite">
                {source.lastSyncedAt
                  ? `Last checked ${formatRelativeTimeFromNow(source.lastSyncedAt).toLowerCase()}.`
                  : "Checking for the merge…"}
              </span>
            </span>
          ) : connected && source?.repo ? (
            <span className="flex flex-col gap-3">
              <span>
                {appName} pulls the policy from this repository. Every change is
                a reviewed pull request.
              </span>
              <a
                href={`${sync.data?.githubWebUrl}/${source.repo}`}
                target="_blank"
                rel="noreferrer"
                title={source.repo}
                className="block truncate rounded-md border bg-background px-3 py-2 font-mono text-xs text-foreground hover:underline underline-offset-4"
              >
                <RepoName repo={source.repo} />
              </a>
            </span>
          ) : sync.data && !sync.data.enabled ? (
            "GitHub sync is turned off on this server."
          ) : stopped && source?.repo ? (
            <span className="flex flex-col gap-3">
              <span>{stoppedSyncText(source.lastSyncedAt)}</span>
              <a
                href={`${sync.data?.githubWebUrl}/${source.repo}`}
                target="_blank"
                rel="noreferrer"
                title={source.repo}
                className="block truncate rounded-md border bg-background px-3 py-2 font-mono text-xs text-foreground hover:underline underline-offset-4"
              >
                <RepoName repo={source.repo} />
              </a>
              {canReadAudit && (
                <Link
                  href={STOPPED_SYNC_AUDIT_HREF}
                  className="text-foreground underline underline-offset-4"
                >
                  See who stopped it
                </Link>
              )}
            </span>
          ) : (
            "Keep your guardrail policy in a repository, so every change is a reviewed pull request."
          )
        }
        action={
          // A setup that waits is finished from the Finish setup notice above.
          !sync.data?.enabled ? null : !canManage ? (
            connected ? null : stopped ? (
              <p className="text-sm text-muted-foreground">
                Ask an administrator to reconnect the repository.
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">
                Ask an administrator to connect a repository.
              </p>
            )
          ) : connected || failed || stopped ? (
            <Button size="sm" variant="outline" asChild>
              <Link href="/settings/guardrails">
                <span>Sync settings</span>
                <ArrowRight />
              </Link>
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setCreating(true)}
            >
              <Github />
              <span>Create repository</span>
            </Button>
          )
        }
      />
      {creating && <GithubSyncSetupDialog onOpenChange={setCreating} />}
    </>
  );
}

function ValidationCard() {
  const history = useOpenAppaPolicyTestRuns(true);
  const collection = useOpenAppaPolicyTests(true);
  // Without the files (a GitHub source the viewer cannot read), the newest run
  // stands in for the current one, as before files were compared.
  const files = collection.data?.error ? undefined : collection.data?.files;
  const known = Boolean(files);
  const summary =
    history.data && files ? validationSuiteSummary(files, history.data) : null;
  const newest = history.data?.[0] ?? null;
  const fallback = !known && newest ? newest : null;
  const status = summary?.status ?? (fallback && validationRunStatus(fallback));
  const lastRun = summary
    ? `Last run ${formatDate({ date: summary.runAt })} · ${validationSummaryText(summary)}`
    : fallback
      ? `Last run ${formatDate({ date: fallback.createdAt })} · ${fallback.files.length ? `${fallback.files.filter((file) => file.status === "passed").length} of ${fallback.files.length} passed` : "could not run"}`
      : null;
  const pending =
    history.isPending || (collection.isPending && !collection.isError);
  const noFiles = known && files?.length === 0;
  return (
    <StatusCard
      icon={<ClipboardCheck />}
      title="Validations"
      status={
        history.isError || pending || noFiles ? undefined : (
          <ValidationStatusBadge status={status ?? "not_run"} />
        )
      }
      action={
        <div className="flex flex-wrap gap-2">
          <OpenAppaChatButton
            size="sm"
            variant="outline"
            promptKey="writeValidations"
            permissions={{ guardrailsPolicy: ["read", "update"] }}
          >
            <MessageCircle />
            <span>Write a validation</span>
          </OpenAppaChatButton>
          <Button size="sm" variant="outline" asChild>
            <Link href="/openappa/validation">
              <span>View Validations</span>
              <ArrowRight />
            </Link>
          </Button>
        </div>
      }
    >
      {history.isError ? (
        <InlineNotice
          variant="error"
          action={
            <Button
              size="xs"
              variant="outline"
              onClick={() => history.refetch()}
            >
              <span>Retry</span>
            </Button>
          }
        >
          <CircleX />
          <span className="font-medium">Could not load validation</span>
        </InlineNotice>
      ) : pending ? (
        <Skeleton className="h-32 w-full" />
      ) : noFiles ? (
        <ValidationRunChartPlaceholder
          title="No validations yet"
          description="Unit tests for your policy: each checks that a case is allowed or blocked."
        />
      ) : lastRun ? (
        <section
          className="space-y-3"
          aria-label="Last validation run"
          aria-live="polite"
        >
          <ValidationRunChart bars={validationRunBars(history.data ?? [])} />
          <CardDescription className="text-center">{lastRun}</CardDescription>
        </section>
      ) : (
        <ValidationRunChartPlaceholder
          title="No validations run yet"
          description="Results appear here after a run."
        />
      )}
    </StatusCard>
  );
}

function YellsCard() {
  const summary = useOpenAppaYellsSummary();
  return (
    <StatusCard
      icon={
        <span className="w-6">
          <OpenAppaAlertIcon animated className="w-full overflow-visible" />
        </span>
      }
      title="Yells"
      description="Agent reports of blocks it could not make sense of or get past. Investigate them with the configuration agent."
      action={
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" asChild>
            <Link href="/consults/logs?type=yell&yellStatus=unresolved">
              Review yells <ArrowRight />
            </Link>
          </Button>
        </div>
      }
    >
      {summary.isError ? (
        <Button variant="ghost" size="sm" onClick={() => summary.refetch()}>
          Could not load yells. Retry
        </Button>
      ) : (
        <div className="space-y-1">
          <p className="flex items-baseline gap-2">
            <span className="text-3xl font-semibold tabular-nums">
              {summary.data?.unresolved ?? "—"}
            </span>
            <span className="text-sm text-muted-foreground">unresolved</span>
          </p>
        </div>
      )}
    </StatusCard>
  );
}

function StatusCard({
  icon,
  title,
  status,
  description,
  children,
  action,
}: {
  icon: ReactNode;
  title: string;
  status?: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  action: ReactNode;
}) {
  return (
    <Card className="gap-3 py-4">
      <CardHeader className="flex items-center gap-3 px-4">
        <CardIcon>{icon}</CardIcon>
        <CardTitle className="flex-1 text-sm whitespace-nowrap">
          {title}
        </CardTitle>
        {status}
      </CardHeader>
      <CardContent className="flex-1 px-4 space-y-3">
        {description && (
          <CardDescription className="leading-relaxed">
            {description}
          </CardDescription>
        )}
        {children}
      </CardContent>
      <CardFooter className="px-4">{action}</CardFooter>
    </Card>
  );
}

function CardIcon({ children }: { children: ReactNode }) {
  return (
    <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary [&>svg]:size-4">
      {children}
    </span>
  );
}

function Status({
  done,
  failed,
  stopped,
  children,
}: {
  done?: boolean;
  failed?: boolean;
  stopped?: boolean;
  children: string;
}) {
  return (
    <Badge variant={failed ? "destructive" : "outline"}>
      {failed ? (
        <CircleX />
      ) : done ? (
        <CircleCheck className="text-emerald-600 dark:text-emerald-400" />
      ) : stopped ? (
        <CirclePause className="text-amber-600 dark:text-amber-400" />
      ) : (
        <CircleDashed className="text-muted-foreground" />
      )}
      <span>{children}</span>
    </Badge>
  );
}

/** `owner/name` with the owner dimmed, so the repository name stands out. */
function RepoName({ repo }: { repo: string }) {
  const slash = repo.indexOf("/");
  if (slash === -1) return repo;
  return (
    <>
      <span className="text-muted-foreground">{repo.slice(0, slash + 1)}</span>
      {repo.slice(slash + 1)}
    </>
  );
}
