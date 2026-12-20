"use client";

import { Play, Route, Settings, Square } from "lucide-react";
import { useMemo } from "react";
import {
  isRunActive,
  useDreamerInsights,
  useDreamerPeople,
  useDreamerProposals,
  useDreamerRecords,
  useDreamerRuns,
  useStartDreamerRun,
  useStopDreamerRun,
} from "@/app/dreamer/_parts/dreamer.query";
import {
  CHANGE_KIND_LABELS,
  isDecided,
  KIND_ALL,
  listProposals,
  listQuery,
  OWNER_ALL,
  type OwnerFilter,
  ownerQuery,
  parseKindFilter,
  parseOwnerFilter,
  parseRunFilter,
  proposalStatusLabel,
  type RunFilter,
  type RunTab,
  runQuery,
  serializeOwnerFilter,
  serializeRunFilter,
  trajectoriesHref,
} from "@/app/dreamer/_parts/dreamer.utils";
import { ClientRedirect } from "@/components/client-redirect";
import { Button } from "@/components/kit/button";
import {
  DashboardPage,
  type DashboardMenuItem,
  type DashboardTile,
} from "@/components/kit/dashboard-page";
import { LoadError } from "@/components/kit/load-error";
import { Select } from "@/components/kit/select";
import { Skeleton } from "@/components/kit/skeleton";
import { TableEmpty } from "@/components/kit/table";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { DreamerFilter } from "./_parts/dreamer-filter";
import { figure, runFacts, runName } from "./_parts/dreamer-labels";
import { InsightsTable } from "./_parts/insights-table";
import { ProposalsTable } from "./_parts/proposals-table";
import { RecordsTable } from "./_parts/records-table";
import type { PageProps } from "./_parts/table-utils";

/**
 * Nocturne as a dashboard. The page bar holds the tabs (Proposals, Insights,
 * Records), the run the lists are of, and one filter (whose, and the
 * proposals' type); the ⋯ menu starts or stops a run and opens the run's
 * trajectories and the settings. The tiles count what the list holds, or
 * what the run read; the table lists it, a row opening the item's page.
 */
export default function NextDreamerPage() {
  usePageTitle("Nocturne");
  const { searchParams, setFilters, pageIndex, pageSize, setPagination } =
    useDataTableQueryParams();
  const runs = useDreamerRuns();
  const startRun = useStartDreamerRun();
  const stopRun = useStopDreamerRun();
  const people = useDreamerPeople();
  const admin = people.data?.admin ?? false;

  const rawTab = searchParams.get("tab");
  const tab = tabOf(rawTab);
  const owner = parseOwnerFilter(searchParams.get("owner"));
  const kind = parseKindFilter(searchParams.get("kind"));
  const runIds = runs.data?.map((run) => run.id) ?? [];
  const runTab: RunTab | null = tab === "records" ? null : tab;
  const run = runTab && parseRunFilter(searchParams.get("run"), runTab, runIds);
  const runId = run ? runQuery(run) : undefined;
  const shownRun = runs.data?.find((each) => each.id === runId);
  const activeRun = runs.data?.find(isRunActive);
  const lastRun = runs.data?.[0];
  const itemsOwner = ownerQuery(owner, "items");
  const ready = runs.isSuccess;

  const proposals = useDreamerProposals({
    runId,
    owner: itemsOwner,
    enabled: ready && tab === "proposals",
  });
  const insights = useDreamerInsights({
    runId,
    owner: itemsOwner,
    enabled: ready && tab === "insights",
  });
  const records = useDreamerRecords({
    limit: pageSize,
    offset: pageIndex * pageSize,
    owner: tab === "records" ? ownerQuery(owner, "records") : undefined,
    enabled: tab === "records",
  });
  const listed = useMemo(
    () => listProposals(proposals.data ?? [], kind),
    [proposals.data, kind],
  );

  const page: PageProps = {
    pageIndex,
    pageSize,
    onChange: setPagination,
  };
  const hasActiveFilters =
    owner.kind !== "all" ||
    (tab === "proposals" && kind !== undefined) ||
    (runTab !== null &&
      run !== null &&
      serializeRunFilter(run, runTab, runIds) !== null);
  const clearFilters = () => setFilters({ owner: null, run: null, kind: null });
  const clearAction = hasActiveFilters && (
    <Button variant="secondary" onClick={clearFilters}>
      Clear filters
    </Button>
  );

  // The Settings tab of the old page is a page of its own now.
  if (rawTab === "settings") {
    return <ClientRedirect to="/next/dreamer/settings" />;
  }

  // Each tab keeps the filters picked, and starts at its first page.
  const tabHref = (id: TabId) => {
    const params = new URLSearchParams(searchParams.toString());
    for (const key of ["tab", "page", "pageSize"]) params.delete(key);
    if (id !== "proposals") params.set("tab", id);
    const query = params.toString();
    return query ? `${PATH}?${query}` : PATH;
  };

  // A person to pick is offered only to a dreamer admin; a record is never
  // the team's, so the records have no Team.
  const ownerOptions = [
    { value: OWNER_ALL, label: "All" },
    { value: ownerValue({ kind: "mine" }), label: "Mine" },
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
  const ownerChoice = {
    value: ownerValue(owner),
    options: ownerOptions,
    onChange: (value: string) =>
      setFilters({ owner: serializeOwnerFilter(parseOwnerFilter(value)) }),
  };
  // Only a dreamer admin reads others' records: nothing to filter otherwise.
  const filter =
    tab === "records" ? (
      admin && <DreamerFilter noun="records" owner={ownerChoice} />
    ) : (
      <DreamerFilter
        noun={tab}
        owner={ownerChoice}
        type={
          tab === "proposals"
            ? {
                value: kind ?? KIND_ALL,
                options: [
                  { value: KIND_ALL, label: "All types" },
                  ...Object.entries(CHANGE_KIND_LABELS).map(
                    ([value, label]) => ({ value, label }),
                  ),
                ],
                onChange: (value: string) =>
                  setFilters({ kind: parseKindFilter(value) ?? null }),
              }
            : undefined
        }
      />
    );

  const runPicker = runTab && run && (
    <div className="w-44 sm:w-56">
      <Select
        aria-label="Run"
        value={runs.data?.length ? runValue(run) : ""}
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
        disabled={!runs.data?.length}
        options={[
          ...(runTab === "proposals" && runs.data?.length
            ? [{ value: RUN_FOR_REVIEW, label: "Up for review" }]
            : []),
          ...(runs.data ?? []).map((each) => ({
            value: each.id,
            label: runName(each),
            description: runFacts(each),
          })),
        ]}
        searchPlaceholder="Search runs…"
      />
    </div>
  );

  // With Up for review picked there is no run: the latest one is offered.
  const trajectoryRun = admin ? (shownRun ?? lastRun) : undefined;
  const menu: DashboardMenuItem[] = [
    ...(activeRun
      ? [
          {
            label: `Stop run ${activeRun.seq}`,
            description: runFacts(activeRun),
            icon: <Square />,
            onSelect: () => {
              if (!stopRun.isPending) stopRun.mutate(activeRun.id);
            },
          },
        ]
      : runs.isSuccess
        ? RUN_SESSIONS.map((sessions) => ({
            label: `Run on ${sessions} sessions`,
            description: "Each person's newest",
            icon: <Play />,
            onSelect: () => {
              if (!startRun.isPending) startRun.mutate(sessions);
            },
          }))
        : []),
    ...(trajectoryRun
      ? [
          {
            label: "Trajectories",
            description: runName(trajectoryRun),
            icon: <Route />,
            href: trajectoriesHref(trajectoryRun.id),
          },
        ]
      : []),
    { label: "Settings", icon: <Settings />, href: `${PATH}/settings` },
  ];

  const tabs = {
    "aria-label": "Nocturne",
    value: tab,
    items: TABS.map(({ id, label }) => ({
      value: id,
      label,
      href: tabHref(id),
    })),
  };

  if (tab === "records") {
    const total = records.data?.pagination.total;
    return (
      <DashboardPage
        title="Nocturne"
        tabs={tabs}
        timeRange={null}
        filter={filter}
        menu={menu}
        busy={records.isPending}
        tiles={[
          {
            label: "Records",
            value: figure(total),
            pending: records.isPending,
          },
          {
            label: "Read by the last run",
            value: figure(lastRun?.sessions),
            pending: runs.isPending,
          },
        ]}
        table={
          records.isLoadingError ? (
            <TableLoadError
              title="Couldn't load records"
              onRetry={() => void records.refetch()}
            />
          ) : records.isPending ? (
            <TableSkeleton />
          ) : !total ? (
            <TableEmpty
              title={
                hasActiveFilters
                  ? "No records match your filters"
                  : "No records yet"
              }
              description={
                hasActiveFilters
                  ? undefined
                  : "Send your Claude Code sessions from this machine."
              }
              action={clearAction}
            />
          ) : (
            <RecordsTable
              records={records.data?.data ?? []}
              total={total}
              userId={people.data?.userId}
              showPerson={admin}
              page={page}
            />
          )
        }
      />
    );
  }

  const items = tab === "proposals" ? proposals : insights;
  const pending = !ready || items.isPending;
  const noun = tab;
  const count =
    tab === "proposals" ? listed.length : (insights.data ?? []).length;
  const tiles: DashboardTile[] =
    tab === "proposals"
      ? [
          {
            label: "To review",
            value: figure(listed.filter((each) => !isDecided(each)).length),
            pending,
          },
          {
            label: "Applied",
            value: figure(
              listed.filter((each) =>
                APPLIED.includes(proposalStatusLabel(each)),
              ).length,
            ),
            pending,
          },
          {
            label: "Dismissed",
            value: figure(
              listed.filter((each) => proposalStatusLabel(each) === "Dismissed")
                .length,
            ),
            pending,
          },
        ]
      : [
          { label: "Insights", value: figure(count), pending },
          {
            label: "Pieces read",
            value: figure(shownRun?.sessions),
            pending: runs.isPending,
          },
          {
            label: "Model calls",
            value: figure(shownRun?.callsDone),
            pending: runs.isPending,
          },
        ];

  return (
    <DashboardPage
      title="Nocturne"
      tabs={tabs}
      timeRange={runPicker}
      filter={filter}
      menu={menu}
      busy={pending}
      tiles={tiles}
      table={
        runs.isLoadingError ? (
          <TableLoadError
            title="Couldn't load runs"
            onRetry={() => void runs.refetch()}
          />
        ) : items.isLoadingError ? (
          <TableLoadError
            title={`Couldn't load ${noun}`}
            onRetry={() => void items.refetch()}
          />
        ) : pending ? (
          <TableSkeleton />
        ) : count === 0 ? (
          <TableEmpty
            title={
              hasActiveFilters
                ? `No ${noun} match your filters`
                : `No ${noun} yet`
            }
            description={
              hasActiveFilters
                ? undefined
                : "A run finds them in the sessions people sent."
            }
            action={clearAction}
          />
        ) : tab === "proposals" ? (
          <ProposalsTable
            proposals={listed}
            query={listQuery({ runId, owner: itemsOwner, kind })}
            page={page}
          />
        ) : (
          <InsightsTable
            insights={insights.data ?? []}
            query={listQuery({ runId, owner: itemsOwner })}
            page={page}
          />
        )
      }
    />
  );
}

// === internal ===

const PATH = "/next/dreamer";

type TabId = "proposals" | "insights" | "records";

const TABS: { id: TabId; label: string }[] = [
  { id: "proposals", label: "Overview" },
  { id: "insights", label: "Insights" },
  { id: "records", label: "Records" },
];

function tabOf(raw: string | null): TabId {
  return TABS.find((tab) => tab.id === raw)?.id ?? "proposals";
}

/** The run select's value for what is up for review. */
const RUN_FOR_REVIEW = "review";

function runValue(run: RunFilter): string {
  return run.kind === "review" ? RUN_FOR_REVIEW : run.id;
}

function ownerValue(owner: OwnerFilter): string {
  return serializeOwnerFilter(owner) ?? OWNER_ALL;
}

/** The statuses of a proposal whose change went out. */
const APPLIED = ["Applied", "PR opened"];

/** How many of each person's newest sessions a run can read. */
const RUN_SESSIONS = [100, 300, 500];

function TableLoadError({
  title,
  onRetry,
}: {
  title: string;
  onRetry: () => void;
}) {
  return (
    <div className="p-4">
      <LoadError variant="inline" title={title} onRetry={onRetry} />
    </div>
  );
}

function TableSkeleton() {
  return (
    <div className="flex flex-col gap-2 p-4">
      {[0, 1, 2, 3, 4].map((row) => (
        <Skeleton key={row} className="h-8 w-full" />
      ))}
    </div>
  );
}
