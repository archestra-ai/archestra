"use client";

import { format } from "date-fns/format";
import {
  ChevronDown,
  CircleAlert,
  Loader2,
  Play,
  Route,
  Square,
} from "lucide-react";
import {
  CollectionFilters,
  FilterBar,
  FilterSelect,
} from "@/components/filter-bar";
import Link from "@/components/link";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useLocalAppView } from "@/lib/local-app-view";
import { useLocalMode } from "@/lib/local-mode.context";
import { DiscoveryView } from "./_parts/discovery-view";
import { InsightsTab } from "./_parts/insights-tab";
import { LocalViewFirstRun } from "./_parts/local-view-first-run";
import {
  type NocturneRun,
  isRunActive,
  useNocturnePeople,
  useNocturneRuns,
  useStartNocturneRun,
  useStopNocturneRun,
} from "./_parts/nocturne.query";
import {
  CHANGE_KIND_LABELS,
  defaultRunFilter,
  KIND_ALL,
  OUTCOME_ALL,
  OWNER_ALL,
  type OwnerFilter,
  ownerQuery,
  parseKindFilter,
  parseOutcomeFilter,
  parseOwnerFilter,
  parseRunFilter,
  type RunFilter,
  type RunTab,
  runLabel,
  runQuery,
  runStatusLabel,
  serializeOwnerFilter,
  SKIP_REASON_LABELS,
  serializeRunFilter,
  trajectoriesHref,
} from "./_parts/nocturne.utils";
import { ProposalsTab, type RunListProps } from "./_parts/proposals-tab";
import { RecordsTab } from "./_parts/records-tab";
import { SettingsTab } from "./_parts/settings-tab";
import { useFirstRun } from "./_parts/use-first-run";

export default function NocturnePage() {
  const { searchParams } = useDataTableQueryParams();
  const local = useLocalMode();
  const tab = nocturneTabOf(searchParams.get("tab"));
  return (
    <PageLayout
      title="Nocturne"
      description={
        local
          ? "Rules, skills and setup changes found in your Claude Code sessions."
          : "Rules, skills and setup changes found in the sessions people sent."
      }
      tabs={NOCTURNE_TABS.map(({ id, label }) => ({
        label,
        href: nocturneTabHref(searchParams, "/nocturne", id),
        selected: id === tab,
      }))}
      actionButton={<NocturneRunControls />}
    >
      <NocturneBody />
    </PageLayout>
  );
}

/**
 * The page's header controls: what the last run is doing or when it was,
 * and Run (with how many sessions) or Stop. `plain` writes the run's state
 * as a phrase ("Run 3: Done, 41 calls") rather than with middle dots.
 */
export function NocturneRunControls({ plain = false }: { plain?: boolean }) {
  const runs = useNocturneRuns();
  const startRun = useStartNocturneRun();
  const stopRun = useStopNocturneRun();
  const local = useLocalMode();
  const activeRun = runs.data?.find(isRunActive);
  const lastRun = runs.data?.[0];
  return (
    <div className="flex items-center gap-2">
      {lastRun && (
        <span
          className="flex max-w-40 items-center gap-1.5 truncate text-sm text-muted-foreground sm:max-w-80"
          title={runStatusLabel(lastRun, plain ? ", " : undefined)}
        >
          {isRunActive(lastRun) && (
            <Loader2 className="size-3.5 shrink-0 animate-spin" />
          )}
          <span className="truncate">{lastRunLabel(lastRun, plain)}</span>
        </span>
      )}
      {activeRun ? (
        <Button
          size="sm"
          variant="outline"
          disabled={stopRun.isPending}
          onClick={() => stopRun.mutate(activeRun.id)}
        >
          <Square className="size-4" />
          <span>Stop</span>
        </Button>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" disabled={startRun.isPending || runs.isPending}>
              <Play className="size-4" />
              <span>Run</span>
              <ChevronDown className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {(local ? LOCAL_RUN_SESSIONS : RUN_SESSIONS).map((sessions) => (
              <DropdownMenuItem
                key={sessions}
                onSelect={() => startRun.mutate(sessions)}
              >
                {local
                  ? `Last ${sessions} sessions`
                  : `Last ${sessions} sessions per person`}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

/**
 * The page under its header: the current tab's filters and list, or the
 * settings. The tab comes from the URL.
 */
export function NocturneBody() {
  const { searchParams, setFilters } = useDataTableQueryParams();
  // The local app has one person: nobody else to filter by.
  const local = useLocalMode();
  const runs = useNocturneRuns({ watchFirstRun: local });
  const people = useNocturnePeople();
  const admin = people.data?.admin ?? false;
  // Until a first run is done, the local app shows it going in place of the
  // lists; its settings stay as they are.
  const firstRun = useFirstRun(local ? runs.data : undefined);
  const localView = useLocalAppView();

  const tab = nocturneTabOf(searchParams.get("tab"));
  const owner = parseOwnerFilter(searchParams.get("owner"));
  const kind = parseKindFilter(searchParams.get("kind"));
  const outcome = parseOutcomeFilter(searchParams.get("outcome"));
  const runIds = runs.data?.map((run) => run.id) ?? [];
  const runTab: RunTab | null =
    tab === "proposals" || tab === "insights" ? tab : null;
  const run = runTab && parseRunFilter(searchParams.get("run"), runTab, runIds);
  const lastRun = runs.data?.[0];
  const hasActiveFilters =
    owner.kind !== "all" ||
    (tab === "proposals" && kind !== undefined) ||
    (tab === "insights" && outcome !== undefined) ||
    (runTab !== null &&
      run !== null &&
      serializeRunFilter(run, runTab, runIds) !== null);
  const clearFilters = () =>
    setFilters({ owner: null, run: null, kind: null, outcome: null });
  const runList: RunListProps | null =
    run && !runs.isLoadingError
      ? {
          runId: runQuery(run),
          owner: ownerQuery(owner, "items"),
          ready: runs.isSuccess,
          hasActiveFilters,
          onClearFilters: clearFilters,
        }
      : null;
  // With Up for review picked there is no run: the latest one is offered.
  const trajectoryRunId = admin
    ? run?.kind === "run"
      ? run.id
      : lastRun?.id
    : undefined;
  // A person to pick is offered only to a nocturne admin; a record is never
  // the team's, so the records tab has no Team.
  const ownerItems = [
    { value: OWNER_ALL, label: "All" },
    { value: ownerValue({ kind: "mine" }), label: local ? "Personal" : "Mine" },
    ...(tab === "records"
      ? []
      : [{ value: ownerValue({ kind: "team" }), label: "Team" }]),
    ...(admin
      ? (people.data?.people ?? [])
          .filter((person) => person.userId !== people.data?.userId)
          .map((person) => ({
            value: ownerValue({ kind: "person", userId: person.userId }),
            label: person.name,
          }))
      : []),
  ];
  const ownerFilter = (
    <FilterSelect
      value={ownerValue(owner)}
      inactiveValue={OWNER_ALL}
      onValueChange={(value) =>
        setFilters({ owner: serializeOwnerFilter(parseOwnerFilter(value)) })
      }
      ariaLabel="Whose"
      items={ownerItems}
      searchPlaceholder="Search people…"
    />
  );

  if (firstRun && firstRun.kind !== "failed" && tab !== "settings") {
    return localView ? (
      <LocalViewFirstRun firstRun={firstRun} />
    ) : (
      <DiscoveryView firstRun={firstRun} />
    );
  }

  return (
    <>
      {firstRun?.kind === "failed" && tab !== "settings" && (
        <InlineNotice variant="error" className="mb-4">
          <CircleAlert />
          <span className="font-medium">The first run did not finish</span>
          <InlineNoticeText>
            {firstRun.run.error ?? "It stopped before it was done."} Use Run to
            try again.
          </InlineNoticeText>
        </InlineNotice>
      )}
      {runTab && run && (
        <CollectionFilters>
          <FilterBar
            leading
            actions={
              trajectoryRunId && (
                <Button asChild size="sm" variant="ghost">
                  <Link href={trajectoriesHref(trajectoryRunId)}>
                    <Route className="size-4" />
                    <span>Trajectories</span>
                  </Link>
                </Button>
              )
            }
          >
            <FilterSelect
              value={runs.data?.length ? runValue(run) : ""}
              inactiveValue={
                runs.data?.length
                  ? runValue(defaultRunFilter(runTab, runIds))
                  : ""
              }
              onValueChange={(value) =>
                setFilters({
                  run: serializeRunFilter(
                    parseRunFilter(value, runTab, runIds),
                    runTab,
                    runIds,
                  ),
                })
              }
              placeholder="No runs yet"
              ariaLabel="Run"
              disabled={!runs.data?.length}
              items={[
                ...(runTab === "proposals" && runs.data?.length
                  ? [{ value: RUN_FOR_REVIEW, label: "Up for review" }]
                  : []),
                ...(runs.data ?? []).map((item) => ({
                  value: item.id,
                  label: runLabel(item),
                })),
              ]}
              searchPlaceholder="Search runs…"
            />
            {ownerFilter}
            {runTab === "proposals" && (
              <FilterSelect
                value={kind ?? KIND_ALL}
                inactiveValue={KIND_ALL}
                onValueChange={(value) =>
                  setFilters({ kind: parseKindFilter(value) ?? null })
                }
                ariaLabel="Type"
                items={[
                  { value: KIND_ALL, label: "All types" },
                  ...Object.entries(CHANGE_KIND_LABELS).map(
                    ([value, label]) => ({ value, label }),
                  ),
                ]}
              />
            )}
            {runTab === "insights" && (
              <FilterSelect
                value={outcome ?? OUTCOME_ALL}
                inactiveValue={OUTCOME_ALL}
                onValueChange={(value) =>
                  setFilters({ outcome: parseOutcomeFilter(value) ?? null })
                }
                ariaLabel="Outcome"
                items={[
                  { value: OUTCOME_ALL, label: "All outcomes" },
                  { value: "proposed", label: "Has a proposal" },
                  ...Object.entries(SKIP_REASON_LABELS).map(
                    ([value, label]) => ({ value, label: `Skipped: ${label}` }),
                  ),
                ]}
              />
            )}
          </FilterBar>
        </CollectionFilters>
      )}
      {tab === "records" && admin && !local && (
        <CollectionFilters>
          <FilterBar leading>{ownerFilter}</FilterBar>
        </CollectionFilters>
      )}
      {runTab && runs.isLoadingError && (
        <QueryLoadError
          title="Couldn't load runs"
          onRetry={() => runs.refetch()}
        />
      )}
      {runList && tab === "proposals" && (
        <ProposalsTab {...runList} kind={kind} />
      )}
      {runList && tab === "insights" && (
        <InsightsTab {...runList} outcome={outcome} />
      )}
      {tab === "records" && <RecordsTab owner={ownerQuery(owner, "records")} />}
      {tab === "settings" && <SettingsTab />}
    </>
  );
}

// === internal ===

/**
 * When the last run was; what it is doing or could not do, while it goes on
 * and when it failed or left something out.
 */
function lastRunLabel(run: NocturneRun, plain: boolean): string {
  if (run.status === "done" && !run.error)
    return `Last run ${format(new Date(run.startedAt), "d MMM, HH:mm")}`;
  return plain
    ? `Run ${run.seq}: ${runStatusLabel(run, ", ")}`
    : `#${run.seq} · ${runStatusLabel(run)}`;
}

export type NocturneTabId = "proposals" | "insights" | "records" | "settings";

/** The run select's value for what is up for review. */
const RUN_FOR_REVIEW = "review";

function runValue(run: RunFilter): string {
  return run.kind === "review" ? RUN_FOR_REVIEW : run.id;
}

function ownerValue(owner: OwnerFilter): string {
  return serializeOwnerFilter(owner) ?? OWNER_ALL;
}

/** How many of each person's newest sessions a run can read. */
const RUN_SESSIONS = [100, 300, 500];

/**
 * The same, in the local app: one person's newest sessions. Five is a first
 * try of a new key and models at a small cost.
 */
const LOCAL_RUN_SESSIONS = [5, 20, 50, 100];

export const NOCTURNE_TABS: { id: NocturneTabId; label: string }[] = [
  { id: "proposals", label: "Proposals" },
  { id: "insights", label: "Insights" },
  { id: "records", label: "Records" },
  { id: "settings", label: "Settings" },
];

export function nocturneTabOf(raw: string | null): NocturneTabId {
  return NOCTURNE_TABS.find((tab) => tab.id === raw)?.id ?? "proposals";
}

/**
 * A tab's address on the page at `path`: it keeps the filters picked, and
 * starts at its first page.
 */
export function nocturneTabHref(
  searchParams: URLSearchParams,
  path: string,
  id: NocturneTabId,
): string {
  const params = new URLSearchParams(searchParams.toString());
  for (const key of ["tab", "page", "pageSize"]) params.delete(key);
  if (id !== "proposals") params.set("tab", id);
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}
