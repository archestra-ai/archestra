"use client";

import { ClipboardCheck, Github, MessageCircle } from "lucide-react";
import { type ReactNode, useState } from "react";
import { GithubSyncSetupDialog } from "@/app/openappa/_parts/github-sync-setup-dialog";
import {
  STOPPED_SYNC_AUDIT_HREF,
  stoppedSyncText,
} from "@/app/openappa/_parts/stopped-sync";
import {
  type ValidationSuiteSummary,
  validationRunStatus,
  validationSuiteSummary,
} from "@/app/openappa/_parts/validation-run-history";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { RowList } from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { Truncate } from "@/components/kit/truncate";
import Link from "@/components/link";
import { OpenAppaAlertIcon } from "@/components/openappa-icon";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useAppaGithubSync } from "@/lib/openappa-github-sync.query";
import {
  useOpenAppaPolicyTestRuns,
  useOpenAppaPolicyTests,
} from "@/lib/openappa-policy-tests.query";
import { useOpenAppaYellsSummary } from "@/lib/openappa-yells.query";
import { formatDate, formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { ChatButton } from "./chat-button";
import { GUARDRAILS_HREF } from "./guardrails-page";

/** Where the policy syncs from, how its validations ran, and what agents reported. */
export function HealthSection() {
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
    <Section title="Policy health">
      <RowList>
        {canReadSettings && <SyncRow />}
        {canReadPolicy && <ValidationRow />}
        {canReadYells && <YellsRow />}
      </RowList>
    </Section>
  );
}

// ===

/** A row of the card: icon, name with its status beside it, a line, actions. */
function HealthRow({
  icon,
  title,
  status,
  children,
  actions,
}: {
  icon: ReactNode;
  title: string;
  status?: ReactNode;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
      <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground [&_svg:not([class*='size-'])]:size-4">
        {icon}
      </span>
      <div className="min-w-0 flex-[1_1_16rem]">
        <p className="flex min-w-0 items-center gap-2 text-sm font-medium text-strong">
          <span>{title}</span>
          {status}
        </p>
        <div className="min-w-0 text-sm text-muted-foreground">{children}</div>
      </div>
      {actions && (
        <div className="ml-7 flex shrink-0 flex-wrap items-center gap-2 sm:ml-0">
          {actions}
        </div>
      )}
    </div>
  );
}

function SyncRow() {
  const sync = useAppaGithubSync();
  const { data: canManage } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const appName = useAppName();
  const [creating, setCreating] = useState(false);
  const source = sync.data?.source ?? null;
  const connected = Boolean(source?.interval);
  const failed = source?.lastSyncError;
  const awaitingMerge = connected && !!source?.setupPullRequestNumber;
  // A repository that is saved but no longer pulled: someone stopped the sync.
  const stopped =
    !!sync.data?.enabled && !connected && !failed && !!source?.repo;
  const { data: canReadAudit } = useHasPermissions({ auditLog: ["read"] });
  const status = !sync.data ? null : failed ? (
    <Chip tone="destructive">Sync failed</Chip>
  ) : awaitingMerge ? (
    <Chip tone="info" dot>
      Awaiting initial merge
    </Chip>
  ) : connected ? (
    <Chip tone="success" dot>
      Connected
    </Chip>
  ) : stopped ? (
    <Chip tone="warning" dot>
      Sync stopped
    </Chip>
  ) : (
    <Chip tone="muted" dot="hollow">
      {sync.data.enabled ? "Not connected" : "Not available"}
    </Chip>
  );
  const line = awaitingMerge ? (
    <span aria-live="polite">
      {`Merge the initial policy pull request to finish setup. Your current policy stays active until it merges. ${
        source?.lastSyncedAt
          ? `Last checked ${formatRelativeTimeFromNow(source.lastSyncedAt).toLowerCase()}.`
          : "Checking for the merge…"
      }`}
    </span>
  ) : connected && source?.repo ? (
    <a
      href={`${sync.data?.githubWebUrl}/${source.repo}`}
      target="_blank"
      rel="noreferrer"
      className="flex min-w-0 font-mono text-link hover:underline"
    >
      <Truncate>{source.repo}</Truncate>
    </a>
  ) : sync.data && !sync.data.enabled ? (
    "GitHub sync is turned off on this server."
  ) : stopped && source?.repo ? (
    <span className="flex min-w-0 flex-col">
      <a
        href={`${sync.data?.githubWebUrl}/${source.repo}`}
        target="_blank"
        rel="noreferrer"
        className="flex min-w-0 font-mono text-link hover:underline"
      >
        <Truncate>{source.repo}</Truncate>
      </a>
      <span>
        <span>{stoppedSyncText(source.lastSyncedAt)}</span>
        {canReadAudit && (
          <>
            {" "}
            <Link
              href={STOPPED_SYNC_AUDIT_HREF}
              className="text-link hover:underline"
            >
              See who stopped it
            </Link>
          </>
        )}
      </span>
    </span>
  ) : (
    `Keep your policy in a repository, so every change is a reviewed pull request ${appName} pulls.`
  );
  const actions = !sync.data?.enabled ? null : !canManage ? null : connected ||
    failed ||
    stopped ? (
    <Button asChild>
      <Link href="/settings/guardrails">Sync settings</Link>
    </Button>
  ) : (
    <Button type="button" onClick={() => setCreating(true)}>
      <Github aria-hidden />
      <span>Create repository</span>
    </Button>
  );
  return (
    <>
      <HealthRow
        icon={<Github aria-hidden />}
        title="GitHub sync"
        status={status}
        actions={actions}
      >
        {!canManage && sync.data?.enabled && !connected && !stopped
          ? "Ask an administrator to connect a repository."
          : line}
      </HealthRow>
      {creating && <GithubSyncSetupDialog onOpenChange={setCreating} />}
    </>
  );
}

const VALIDATION_STATUS: Record<
  ValidationSuiteSummary["status"],
  { label: string; tone: "success" | "destructive" | "warning" | "muted" }
> = {
  passed: { label: "Passed", tone: "success" },
  failed: { label: "Failed", tone: "destructive" },
  cannot_run: { label: "Cannot run", tone: "warning" },
  not_run: { label: "Not run", tone: "muted" },
};

function ValidationRow() {
  const history = useOpenAppaPolicyTestRuns(true);
  const collection = useOpenAppaPolicyTests(true);
  // Without the files (a Git source the reader can't read), the newest run
  // stands in for the current one.
  const files = collection.data?.error ? undefined : collection.data?.files;
  const summary =
    history.data && files ? validationSuiteSummary(files, history.data) : null;
  const newest = history.data?.[0] ?? null;
  const fallback = !files && newest ? newest : null;
  const status =
    summary?.status ?? (fallback ? validationRunStatus(fallback) : "not_run");
  const pending =
    history.isPending || (collection.isPending && !collection.isError);
  const noFiles = files?.length === 0;
  const line = history.isError ? (
    <span className="flex items-center gap-2">
      <span>Couldn't load validations.</span>
      <Button type="button" size="sm" onClick={() => void history.refetch()}>
        Retry
      </Button>
    </span>
  ) : pending ? (
    <Skeleton className="mt-1 h-4 w-48" />
  ) : noFiles ? (
    "Unit tests for your policy: each checks that a case is allowed or blocked."
  ) : summary ? (
    `Last run ${formatDate({ date: summary.runAt })}, ${summaryText(summary)}`
  ) : fallback ? (
    `Last run ${formatDate({ date: fallback.createdAt })}, ${
      fallback.files.length
        ? `${fallback.files.filter((file) => file.status === "passed").length} of ${fallback.files.length} passed`
        : "could not run"
    }`
  ) : (
    "Results show here after a run."
  );
  const shownStatus =
    history.isError || pending || noFiles ? null : VALIDATION_STATUS[status];
  return (
    <HealthRow
      icon={<ClipboardCheck aria-hidden />}
      title="Validations"
      status={
        shownStatus && <Chip tone={shownStatus.tone}>{shownStatus.label}</Chip>
      }
      actions={
        <>
          <ChatButton
            subject={{ kind: "prompt", promptKey: "writeValidations" }}
            permissions={{ guardrailsPolicy: ["read", "update"] }}
          >
            <MessageCircle aria-hidden />
            <span>Write a validation</span>
          </ChatButton>
          <Button asChild>
            <Link href={`${GUARDRAILS_HREF}/validation`}>View</Link>
          </Button>
        </>
      }
    >
      {line}
    </HealthRow>
  );
}

function summaryText(summary: ValidationSuiteSummary) {
  if (summary.error) return "cannot run";
  const replayed = summary.total - summary.notRun;
  return `${summary.passed} of ${replayed} passed${summary.notRun ? `, ${summary.notRun} not run` : ""}`;
}

function YellsRow() {
  const summary = useOpenAppaYellsSummary();
  return (
    <HealthRow
      icon={<OpenAppaAlertIcon className="size-4" />}
      title="Yells"
      actions={
        <Button asChild>
          <Link href="/consults/logs?type=yell&yellStatus=unresolved">
            Review yells
          </Link>
        </Button>
      }
    >
      {summary.isError ? (
        <span className="flex items-center gap-2">
          <span>Couldn't load yells.</span>
          <Button
            type="button"
            size="sm"
            onClick={() => void summary.refetch()}
          >
            Retry
          </Button>
        </span>
      ) : (
        `${summary.data?.unresolved ?? "–"} unresolved: blocks agents couldn't make sense of or get past`
      )}
    </HealthRow>
  );
}
