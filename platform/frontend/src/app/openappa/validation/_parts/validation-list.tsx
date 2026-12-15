"use client";

import type { ColumnDef } from "@tanstack/react-table";
import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  ExternalLink,
  History,
  Info,
  Loader2,
  LockKeyhole,
  MessageCircle,
  MoreHorizontal,
  Play,
  Trash2,
  X,
} from "lucide-react";
import { type CSSProperties, type ReactNode, useMemo, useState } from "react";
import {
  openRowOnPlainClick,
  RowClickShield,
} from "@/components/agent-pages/row-click-shield";
import { filterSearchClass } from "@/components/filter-bar";
import Link from "@/components/link";
import { SearchInput } from "@/components/search-input";
import { TableRowActions } from "@/components/table-row-actions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Skeleton } from "@/components/ui/skeleton";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useRouter, useSearchParams } from "@/lib/navigation";
import type { PolicyTestRun } from "@/lib/openappa-policy-tests.query";
import { formatCompactRelativeTime, formatDate } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { EnvironmentSelect } from "../../_parts/environment-select";
import { useManagedValidationsLink } from "../../_parts/github-managed-policy-notice";
import {
  OpenAppaChatButton,
  useOpenAppaChatLaunch,
} from "../../_parts/openappa-chat-button";
import { OpenAppaPageAction } from "../../_parts/openappa-page-action";
import {
  validationEnvironment,
  validationFileStates,
  validationKeptOutOfSight,
  validationName,
} from "../../_parts/validation-run-history";
import { useValidation, validationFileHref } from "./validation-context";
import {
  statusLabel,
  ValidationNotices,
  ValidationRunNotices,
} from "./validation-parts";

// ===========================================================================
// Refined table: one primary action, a summary strip that doubles as the
// status filter, and rows that say why a file fails instead of a pill.
// ===========================================================================

export function ValidationList({
  runAll,
  runFile,
  openRun,
  requestDelete,
}: {
  /** Start a full run and follow it in the runner panel. */
  runAll: () => void;
  runFile: (path: string) => void;
  /** Open a recorded run in the runner panel. */
  openRun: (runId: string) => void;
  /** Ask to delete these files; undefined when files are read-only. */
  requestDelete?: (paths: string[]) => void;
}) {
  const suite = useValidation();
  const router = useRouter();
  // Filters live in the URL so returning from a file restores them.
  const params = useSearchParams();
  const environments = suite.collection.environments;
  const environment =
    environments.find((item) => item.environment === params.get("environment"))
      ?.environment ?? null;
  const allRows = useRows();
  // Every validation belongs to one environment: the filter keeps its own.
  const rows = useMemo(
    () =>
      environment === null
        ? allRows
        : allRows.filter((row) => row.environment?.id === environment),
    [allRows, environment],
  );
  const filter: FileStatus | "all" =
    STRIP.find((item) => item.status === params.get("status"))?.status ?? "all";
  const [query, setQueryState] = useState(() => params.get("search") ?? "");
  function updateQuery(next: {
    status?: string | null;
    search?: string;
    environment?: string | null;
  }) {
    const search = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(next)) {
      if (value) search.set(key, value);
      else search.delete(key);
    }
    // A narrowed list starts from its first page.
    search.delete("page");
    router.replace(`/openappa/validation${search.size ? `?${search}` : ""}`, {
      scroll: false,
    });
  }
  function setFilter(next: FileStatus | "all") {
    updateQuery({ status: next === "all" ? null : next });
  }
  function setQuery(next: string) {
    setQueryState(next);
    updateQuery({ search: next.trim() });
  }
  const loading = !suite.history.data && suite.history.isLoading;
  const lastRun = suite.history.data?.[0];
  const canDelete = canDeleteValidations(suite);
  const lastRunTitle = lastRun
    ? `Last run ${formatDate({ date: lastRun.createdAt })} · policy revision ${lastRun.policyRevision}. Open it.`
    : "";

  const counts = useMemo(() => {
    const c: Record<FileStatus, number> = {
      passed: 0,
      failed: 0,
      cannot_run: 0,
      not_run: 0,
    };
    for (const row of rows) c[row.status] += 1;
    return c;
  }, [rows]);
  const stripItems = STRIP.filter(
    (item) => item.status === "passed" || counts[item.status] > 0,
  );

  const needle = query.trim().toLowerCase();
  const visible = rows
    .filter((row) => filter === "all" || row.status === filter)
    .filter(
      (row) =>
        !needle ||
        row.name.toLowerCase().includes(needle) ||
        row.path.toLowerCase().includes(needle) ||
        row.environment?.name.toLowerCase().includes(needle),
    )
    .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);

  const columns: ColumnDef<Row>[] = [
    {
      id: "name",
      header: "Name",
      cell: ({ row }) => (
        <NameCell
          row={row.original}
          running={suite.runningPath === row.original.path}
          // With one environment there is nothing to tell apart.
          placed={environments.length > 1}
        />
      ),
    },
    {
      id: "lastRun",
      header: "Last run",
      size: 110,
      cell: ({ row }) => {
        const { runAt, runId, name } = row.original;
        if (suite.runningPath === row.original.path)
          return <span className="text-muted-foreground">Running…</span>;
        if (!runAt || !runId)
          return <span className="text-muted-foreground">Never</span>;
        return (
          <RowClickShield>
            <UnstyledButton
              onClick={() => openRun(runId)}
              title={formatDate({ date: runAt })}
              aria-label={`${name}: last run ${formatCompactRelativeTime(runAt)}. Open run`}
              className="text-muted-foreground tabular-nums underline-offset-4 hover:text-foreground hover:underline"
            >
              {formatCompactRelativeTime(runAt)}
            </UnstyledButton>
          </RowClickShield>
        );
      },
    },
    {
      id: "actions",
      header: "Actions",
      size: 100,
      enableHiding: false,
      cell: ({ row }) => {
        const { path, name } = row.original;
        const running = suite.runningPath === path;
        return (
          <RowClickShield>
            <TableRowActions
              itemName={name}
              actions={[
                {
                  icon: running ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Play className="h-4 w-4" />
                  ),
                  label: "Run",
                  permissions: { guardrailsPolicy: ["update"] },
                  disabled: !suite.runnable,
                  disabledTooltip: suite.busy
                    ? "Wait for the current run to finish"
                    : "Refresh the page to run",
                  onClick: () => runFile(path),
                },
                ...(requestDelete
                  ? [
                      {
                        icon: <Trash2 className="h-4 w-4" />,
                        label: "Delete",
                        variant: "destructive" as const,
                        permissions: { guardrailsPolicy: ["update"] },
                        disabled: !canDelete,
                        disabledTooltip: "Wait for the current run to finish",
                        onClick: () => requestDelete([path]),
                      },
                    ]
                  : []),
              ]}
            />
          </RowClickShield>
        );
      },
    },
  ];

  return (
    <div className="-mt-2 space-y-4">
      <OpenAppaPageAction>
        <HeaderActions runAll={runAll} />
      </OpenAppaPageAction>

      <ValidationNotices hideManagedChip />
      <ValidationRunNotices />
      {suite.inspectionError && (
        <InlineNotice variant="error">
          <Info />
          <span className="font-medium">
            Could not inspect validation files
          </span>
          <InlineNoticeText>{suite.inspectionError.message}</InlineNoticeText>
        </InlineNotice>
      )}

      {suite.files.length === 0 ? (
        <EmptySuite />
      ) : (
        <>
          {/* Search, then the summary strip: the counts are the status
              filter. On a phone they are equal tiles on one row, so they
              never wrap into a ragged line; from `sm` up they read inline,
              dot-separated. */}
          <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-3 sm:gap-y-2">
            <SearchInput
              value={query}
              onSearchChange={setQuery}
              syncQueryParams={false}
              objectNamePlural="validations"
              searchFields={["name", "path"]}
              className={filterSearchClass}
            />
            {environments.length > 1 && (
              <EnvironmentSelect
                options={[
                  { id: EVERY_ENVIRONMENT, name: "All environments" },
                  ...environments.map((item) => ({
                    id: item.environment,
                    name: item.name,
                  })),
                ]}
                value={environment ?? EVERY_ENVIRONMENT}
                onChange={(next) =>
                  updateQuery({
                    environment: next === EVERY_ENVIRONMENT ? null : next,
                  })
                }
              />
            )}
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-0.5">
              {loading ? (
                <Skeleton className="h-14 w-full sm:h-5 sm:w-64" />
              ) : (
                <div
                  style={
                    { "--strip-count": stripItems.length } as CSSProperties
                  }
                  className="grid grid-cols-[repeat(var(--strip-count),minmax(0,1fr))] gap-2 sm:flex sm:items-center sm:gap-0.5"
                >
                  {stripItems.map((item, index) => {
                    const active = filter === item.status;
                    return (
                      <span
                        key={item.status}
                        className="contents sm:flex sm:items-center"
                      >
                        {index > 0 && (
                          <span
                            aria-hidden
                            className="hidden px-0.5 text-muted-foreground/50 sm:inline"
                          >
                            ·
                          </span>
                        )}
                        <Button
                          size="xs"
                          variant="ghost"
                          aria-pressed={active}
                          onClick={() =>
                            setFilter(active ? "all" : item.status)
                          }
                          className={cn(
                            "relative grid h-auto min-w-0 grid-cols-[auto_minmax(0,1fr)] justify-items-start gap-x-1.5 gap-y-0.5 rounded-lg border px-3 py-2 text-left font-normal text-muted-foreground has-[>svg]:px-3",
                            "sm:inline-flex sm:h-7 sm:rounded-md sm:border-0 sm:px-2 sm:py-0 sm:text-sm sm:has-[>svg]:px-1.5",
                            active &&
                              "border-foreground/30 bg-muted text-foreground hover:bg-muted dark:hover:bg-muted",
                          )}
                        >
                          <StatusGlyph
                            status={item.status}
                            className="size-3.5"
                          />
                          <span className="text-base font-medium tabular-nums text-foreground sm:text-sm">
                            {counts[item.status]}
                          </span>{" "}
                          <span className="col-span-2 truncate text-xs sm:text-sm">
                            {item.label}
                          </span>
                          {active && (
                            <X className="absolute top-2 right-2 size-3 opacity-60 sm:static" />
                          )}
                        </Button>
                      </span>
                    );
                  })}
                </div>
              )}
              {lastRun && (
                <span className="block text-xs text-muted-foreground first-letter:uppercase sm:flex sm:items-center sm:pl-1 sm:text-sm">
                  <span
                    aria-hidden
                    className="hidden pr-2 text-muted-foreground/50 sm:inline"
                  >
                    ·
                  </span>
                  <span>last run&nbsp;</span>
                  <UnstyledButton
                    onClick={() => openRun(lastRun.id)}
                    title={lastRunTitle}
                    aria-label={`Last run ${formatCompactRelativeTime(lastRun.createdAt)}. Open it`}
                    className="underline-offset-4 hover:text-foreground hover:underline"
                  >
                    {formatCompactRelativeTime(lastRun.createdAt)}
                  </UnstyledButton>
                </span>
              )}
            </div>
          </div>

          <DataTable
            urlPagination
            columns={columns}
            data={visible}
            getRowId={(row) => row.path}
            onRowClick={(row, event) =>
              openRowOnPlainClick(event, () =>
                router.push(validationFileHref(row.path)),
              )
            }
            hidePaginationWhenSinglePage
            tableClassName="min-w-[560px]"
            fixedWidthColumnIds={["lastRun", "actions"]}
            flexibleColumnIds={["name"]}
            hasActiveFilters={
              Boolean(needle) || filter !== "all" || environment !== null
            }
            onClearFilters={() => {
              setQueryState("");
              updateQuery({ status: null, search: "", environment: null });
            }}
            filteredEmptyMessage={
              needle
                ? `No validations match “${query.trim()}”.`
                : filter !== "all"
                  ? EMPTY_FILTER[filter]
                  : `No validations run in ${
                      environments.find(
                        (item) => item.environment === environment,
                      )?.name ?? "this environment"
                    }.`
            }
            emptyMessage="No validations yet."
          />
        </>
      )}
    </div>
  );
}

export function canDeleteValidations(suite: ReturnType<typeof useValidation>) {
  return (
    !suite.github &&
    suite.canWrite &&
    !suite.busy &&
    !suite.sourceChanged &&
    !suite.loadError &&
    !suite.collection.error
  );
}

// ===========================================================================
// Header: Run all + one "…" menu
// ===========================================================================

function HeaderActions({ runAll }: { runAll: () => void }) {
  const { files, runnable, runningAll, busy, github, collection } =
    useValidation();
  const managed = useManagedValidationsLink(collection.activeDirectory);
  const explain = useChatMenuLink("explainValidations");
  const write = useChatMenuLink("writeValidations", {
    guardrailsPolicy: ["read", "update"],
  });
  return (
    <div className="flex items-center gap-2">
      {/* Icon-only on phones, so both actions fit beside the title. */}
      <Button
        size="sm"
        disabled={!runnable || !files.length}
        onClick={runAll}
        className="w-8 has-[>svg]:px-0 sm:w-auto sm:has-[>svg]:px-2.5"
      >
        {runningAll ? <Loader2 className="animate-spin" /> : <Play />}
        <span className="sr-only sm:not-sr-only">Run all</span>
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size="icon-sm"
            variant="outline"
            aria-label="More validation actions"
          >
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <ChatMenuItem link={explain} disabled={busy}>
            <Info />
            <span>Explain validations</span>
          </ChatMenuItem>
          {write.allowed && (
            <ChatMenuItem link={write} disabled={busy}>
              <MessageCircle />
              <span>Write a validation</span>
            </ChatMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem asChild>
            <Link href="/openappa/validation/history">
              <History />
              <span>Run history</span>
            </Link>
          </DropdownMenuItem>
          {github && managed.href && (
            <DropdownMenuItem asChild>
              <a href={managed.href} target="_blank" rel="noopener noreferrer">
                <LockKeyhole />
                <span>{managed.label}</span>
                <ExternalLink className="ml-auto" />
                <span className="sr-only">(opens in new tab)</span>
              </a>
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

type ChatLink = { href: string | null; allowed: boolean };

function useChatMenuLink(
  promptKey: "explainValidations" | "writeValidations",
  permissions?: Parameters<typeof useOpenAppaChatLaunch>[0]["permissions"],
): ChatLink {
  const launch = useOpenAppaChatLaunch({
    subject: { kind: "prompt", promptKey },
    permissions,
  });
  const { data: allowed } = useHasPermissions(launch.permissions);
  return { href: launch.href, allowed: allowed === true };
}

function ChatMenuItem({
  link,
  disabled,
  children,
}: {
  link: ChatLink;
  disabled?: boolean;
  children: ReactNode;
}) {
  if (!link.href || !link.allowed || disabled)
    return <DropdownMenuItem disabled>{children}</DropdownMenuItem>;
  return (
    <DropdownMenuItem asChild>
      <Link href={link.href}>{children}</Link>
    </DropdownMenuItem>
  );
}

// ===========================================================================
// Pieces
// ===========================================================================

function EmptySuite() {
  const { busy } = useValidation();
  return (
    <div className="flex flex-col items-center rounded-lg border border-dashed px-6 py-14 text-center">
      <CircleDashed className="size-6 text-muted-foreground" aria-hidden />
      <p className="mt-3 text-sm font-medium">No validations yet</p>
      <p className="mt-1 max-w-sm text-sm text-muted-foreground">
        A validation replays a list of tool calls against your policy and checks
        each decision. Ask the agent to write one for a case you want to
        protect.
      </p>
      <div className="mt-5 flex flex-wrap justify-center gap-2">
        <OpenAppaChatButton
          size="sm"
          promptKey="writeValidations"
          permissions={{ guardrailsPolicy: ["read", "update"] }}
          disabled={busy}
        >
          <MessageCircle />
          <span>Write a validation</span>
        </OpenAppaChatButton>
        <OpenAppaChatButton
          size="sm"
          variant="outline"
          promptKey="explainValidations"
          disabled={busy}
        >
          <Info />
          <span>Explain validations</span>
        </OpenAppaChatButton>
      </div>
    </div>
  );
}

function NameCell({
  row,
  running,
  placed,
}: {
  row: Row;
  running: boolean;
  /** Whether the row names the environment its validation runs in. */
  placed: boolean;
}) {
  const tone = row.reason ? REASON_TONE[row.status] : null;
  return (
    <div className="flex min-w-0 items-start gap-2.5">
      <span className="flex h-5 shrink-0 items-center">
        <StatusGlyph
          status={running ? "running" : row.status}
          className="size-4"
        />
        <span className="sr-only">
          {running ? "Running" : statusLabel(row.status)}
        </span>
      </span>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          <RowClickShield>
            <Link
              href={validationFileHref(row.path)}
              className="block truncate font-medium hover:underline hover:underline-offset-4"
            >
              {row.name}
            </Link>
          </RowClickShield>
          {placed && row.environment && (
            <span className="flex shrink-0 items-center gap-1">
              <span className="sr-only">Runs in</span>
              <Badge variant="outline" className="font-normal">
                {row.environment.name}
              </Badge>
            </span>
          )}
        </div>
        {row.reason && tone ? (
          <p
            className={cn("mt-0.5 truncate text-xs", tone)}
            title={row.reasonFull || row.reason}
          >
            {row.line !== null && (
              <span className="font-mono opacity-80">L{row.line}</span>
            )}
            {row.line !== null && (
              <span aria-hidden className="px-1 opacity-50">
                ·
              </span>
            )}
            {row.reason}
          </p>
        ) : (
          <p
            className="mt-0.5 truncate font-mono text-xs text-muted-foreground/80"
            title={row.place}
          >
            {row.place}
          </p>
        )}
      </div>
    </div>
  );
}

function StatusGlyph({
  status,
  className,
}: {
  status: FileStatus | "running";
  className?: string;
}) {
  if (status === "running")
    return (
      <Loader2
        aria-hidden
        className={cn("animate-spin text-muted-foreground", className)}
      />
    );
  const Icon = GLYPH[status];
  return <Icon aria-hidden className={cn(GLYPH_COLOR[status], className)} />;
}

// ===========================================================================
// Data
// ===========================================================================

type FileStatus = "passed" | "failed" | "cannot_run" | "not_run";
type Step = PolicyTestRun["files"][number]["steps"][number];
type Row = {
  path: string;
  name: string;
  status: FileStatus;
  runAt: string | null;
  /** One digested line: the first `Why` reason, else the step mismatch, else the headline. */
  reason: string | null;
  /** Every reason, for the hover title. */
  reasonFull: string | null;
  line: number | null;
  /** The newest run that included this file. */
  runId: string | null;
  /** The environment it belongs to and runs in; null for a file the collection places in none. */
  environment: { id: string; name: string } | null;
  /** Where the file is kept, as the second line says it. */
  place: string;
};

/** The validations as rows, each with its newest result and the environment it runs in. */
function useRows(): Row[] {
  const suite = useValidation();
  const runs = suite.history.data;
  return useMemo(() => {
    const states = runs ? validationFileStates(suite.files, runs) : null;
    return suite.files.map((file): Row => {
      const state = states?.get(file.path);
      const own = validationEnvironment(file.path, suite.collection.runsIn);
      let runId: string | null = null;
      let failedStep: Step | null = null;
      for (const run of runs ?? []) {
        const result = run.files.find((item) => item.path === file.path);
        if (!result) continue;
        runId = run.id;
        failedStep =
          result.steps.find((step) => step.status !== "passed") ?? null;
        break;
      }
      const status: FileStatus = state?.status ?? "not_run";
      const inspection =
        suite.summaries?.find((item) => item.path === file.path)?.error ?? null;
      const error =
        status === "failed" || status === "cannot_run"
          ? state?.error || inspection
          : inspection;
      const step = status === "failed" ? failedStep : null;
      const why = withStepReasons(
        step?.error ? digest(step.error) : error ? digest(error) : null,
        step?.reasons,
      );
      const mismatch = step
        ? `Expected ${step.expected}, got ${step.actual ?? "no decision"}`
        : null;
      const reason = why?.reasons[0]
        ? `${why.reasons[0]}${why.reasons.length > 1 ? ` (+${why.reasons.length - 1} more)` : ""}`
        : (mismatch ?? why?.headline ?? null);
      return {
        path: file.path,
        name: validationName(file),
        environment: own ? { id: own.environment, name: own.name } : null,
        // The environment is named beside a file whose folder nobody opens.
        place: validationKeptOutOfSight(file.path, suite.collection)
          ? file.path.slice(file.path.lastIndexOf("/") + 1)
          : file.path,
        status,
        runAt: state?.runAt ?? null,
        reason,
        reasonFull: [mismatch, ...(why?.reasons ?? [])]
          .filter(Boolean)
          .join("\n"),
        line: step?.line ?? null,
        runId,
      };
    });
  }, [suite.files, runs, suite.summaries, suite.collection]);
}

/**
 * The engine's failure text is written for agents. Keep the headline and the
 * `Why:` bullets; drop the Continue/Alternative instructions.
 */
function digest(raw: string) {
  const lines = raw.split("\n");
  let headline = "";
  const reasons: string[] = [];
  let inWhy = false;
  for (const line of lines) {
    const text = line.trim();
    if (!text) continue;
    if (/^why:?$/i.test(text)) {
      inWhy = true;
      continue;
    }
    if (/^[A-Z][\w -]*:$/.test(text)) {
      if (inWhy || headline) break;
      continue;
    }
    if (inWhy) {
      const bullet = /^[-*•]\s+(.*)$/.exec(text);
      if (bullet) reasons.push(capitalize(bullet[1]));
      else if (reasons.length) reasons[reasons.length - 1] += ` ${text}`;
      continue;
    }
    if (!headline) headline = text.replace(/^\[appa\]\s*/i, "");
  }
  return { headline: headline || raw.trim(), reasons };
}

function capitalize(s: string) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

/** The Environment filter's choice that leaves every validation in the list. */
const EVERY_ENVIRONMENT = "all";

const STATUS_ORDER: Record<FileStatus, number> = {
  failed: 0,
  cannot_run: 1,
  not_run: 2,
  passed: 3,
};

const STRIP: { status: FileStatus; label: string }[] = [
  { status: "passed", label: "passing" },
  { status: "failed", label: "failing" },
  { status: "cannot_run", label: "cannot run" },
  { status: "not_run", label: "not run" },
];

const EMPTY_FILTER: Record<FileStatus, string> = {
  passed: "No validation is passing.",
  failed: "Nothing is failing.",
  cannot_run: "Every validation can run.",
  not_run: "Every validation has run.",
};

const GLYPH = {
  passed: CircleCheck,
  failed: CircleX,
  cannot_run: CircleAlert,
  not_run: CircleDashed,
} as const;

const GLYPH_COLOR: Record<FileStatus, string> = {
  passed: "text-green-600 dark:text-green-400",
  failed: "text-red-600 dark:text-red-400",
  cannot_run: "text-yellow-600 dark:text-yellow-400",
  not_run: "text-muted-foreground/60",
};

const REASON_TONE: Record<FileStatus, string> = {
  passed: "text-muted-foreground",
  failed: "text-red-700/90 dark:text-red-400/90",
  cannot_run: "text-yellow-800/90 dark:text-yellow-300/90",
  not_run: "text-yellow-800/90 dark:text-yellow-300/90",
};

/**
 * Prefer the reasons replay recorded for a blocked step; runs recorded before
 * replay kept them have only the engine's text to read them from.
 */
function withStepReasons<T extends { reasons: string[] }>(
  why: T | null,
  reasons: string[] | undefined,
): T | null {
  return why && reasons?.length
    ? { ...why, reasons: reasons.map(capitalize) }
    : why;
}
