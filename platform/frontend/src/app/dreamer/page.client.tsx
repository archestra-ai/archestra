"use client";

import { ChevronDown, Loader2, Play } from "lucide-react";
import { useState } from "react";
import {
  CollectionFilters,
  FilterBar,
  FilterSelect,
} from "@/components/filter-bar";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import {
  DreamerHowToSendDialog,
  HowToSendButton,
} from "./_parts/dreamer-help-dialog";
import {
  isRunActive,
  useDreamerPeople,
  useDreamerRuns,
  useStartDreamerRun,
} from "./_parts/dreamer.query";
import {
  OWNER_ALL,
  ownerQuery,
  parseOwnerFilter,
  runLabel,
  runStatusLabel,
} from "./_parts/dreamer.utils";
import { InsightsTab } from "./_parts/insights-tab";
import { ProposalsTab } from "./_parts/proposals-tab";
import { RecordsTab } from "./_parts/records-tab";
import { SettingsTab } from "./_parts/settings-tab";

export default function DreamerPage() {
  const { searchParams, setFilters } = useDataTableQueryParams();
  const runs = useDreamerRuns();
  const startRun = useStartDreamerRun();
  const people = useDreamerPeople();
  const admin = people.data?.admin ?? false;
  const [howToSend, setHowToSend] = useState(false);

  const tab = tabOf(searchParams.get("tab"));
  const owner = parseOwnerFilter(searchParams.get("owner"));
  const latestRunId = runs.data?.[0]?.id;
  const runId =
    runs.data?.find((run) => run.id === searchParams.get("run"))?.id ??
    latestRunId;
  const runActive = runs.data?.some(isRunActive) ?? false;
  const lastRun = runs.data?.[0];
  const runTab = tab === "proposals" || tab === "insights";
  const hasActiveFilters = owner !== OWNER_ALL || runId !== latestRunId;
  const clearFilters = () => setFilters({ owner: null, run: null });
  // A person to pick is offered only to a dreamer admin; a record is never
  // shared, so the records tab has no Shared.
  const ownerItems = [
    { value: OWNER_ALL, label: "All" },
    { value: "mine", label: "Mine" },
    ...(tab === "records" ? [] : [{ value: "shared", label: "Shared" }]),
    ...(admin
      ? (people.data?.people ?? [])
          .filter((person) => person.userId !== people.data?.userId)
          .map((person) => ({ value: person.userId, label: person.name }))
      : []),
  ];
  const ownerFilter = (
    <FilterSelect
      value={owner}
      inactiveValue={OWNER_ALL}
      onValueChange={(value) =>
        setFilters({ owner: value === OWNER_ALL ? null : value })
      }
      ariaLabel="Whose"
      items={ownerItems}
      searchPlaceholder="Search people…"
    />
  );

  // Each tab keeps the run and owner picked, and starts at its first page.
  const tabHref = (id: TabId) => {
    const params = new URLSearchParams(searchParams.toString());
    for (const key of ["tab", "page", "pageSize"]) params.delete(key);
    if (id !== "proposals") params.set("tab", id);
    const query = params.toString();
    return query ? `/dreamer?${query}` : "/dreamer";
  };

  return (
    <PageLayout
      title="Dreamer"
      description="Rules, skills and setup changes found in the sessions people sent."
      tabs={TABS.map(({ id, label }) => ({
        label,
        href: tabHref(id),
        selected: id === tab,
      }))}
      actionButton={
        <div className="flex items-center gap-2">
          {lastRun && (
            <span
              className="flex max-w-80 items-center gap-1.5 truncate text-sm text-muted-foreground"
              title={runStatusLabel(lastRun)}
            >
              {isRunActive(lastRun) && (
                <Loader2 className="size-3.5 shrink-0 animate-spin" />
              )}
              <span className="truncate">
                #{lastRun.seq} · {runStatusLabel(lastRun)}
              </span>
            </span>
          )}
          <HowToSendButton onClick={() => setHowToSend(true)} />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="sm"
                disabled={runActive || startRun.isPending || runs.isPending}
              >
                <Play className="size-4" />
                <span>Run</span>
                <ChevronDown className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {RUN_SESSIONS.map((sessions) => (
                <DropdownMenuItem
                  key={sessions}
                  onSelect={() => startRun.mutate(sessions)}
                >
                  Last {sessions} sessions per person
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      }
    >
      {runTab && (
        <CollectionFilters>
          <FilterBar leading>
            <FilterSelect
              value={runId ?? ""}
              inactiveValue={latestRunId ?? ""}
              onValueChange={(value) =>
                setFilters({ run: value === latestRunId ? null : value })
              }
              placeholder="No runs yet"
              ariaLabel="Run"
              disabled={!runs.data?.length}
              items={(runs.data ?? []).map((run) => ({
                value: run.id,
                label: runLabel(run),
              }))}
              searchPlaceholder="Search runs…"
            />
            {ownerFilter}
          </FilterBar>
        </CollectionFilters>
      )}
      {tab === "records" && admin && (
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
      {tab === "proposals" && !runs.isLoadingError && (
        <ProposalsTab
          runId={runId}
          owner={ownerQuery(owner, "items")}
          ready={runs.isSuccess}
          hasActiveFilters={hasActiveFilters}
          onClearFilters={clearFilters}
        />
      )}
      {tab === "insights" && !runs.isLoadingError && (
        <InsightsTab
          runId={runId}
          owner={ownerQuery(owner, "items")}
          ready={runs.isSuccess}
          hasActiveFilters={hasActiveFilters}
          onClearFilters={clearFilters}
        />
      )}
      {tab === "records" && (
        <RecordsTab
          owner={ownerQuery(owner, "records")}
          onHowToSend={() => setHowToSend(true)}
        />
      )}
      {tab === "settings" && <SettingsTab />}
      <DreamerHowToSendDialog open={howToSend} onOpenChange={setHowToSend} />
    </PageLayout>
  );
}

// === internal ===

type TabId = "proposals" | "insights" | "records" | "settings";

/** How many of each person's newest sessions a run can read. */
const RUN_SESSIONS = [100, 300, 500];

const TABS: { id: TabId; label: string }[] = [
  { id: "proposals", label: "Proposals" },
  { id: "insights", label: "Insights" },
  { id: "records", label: "Records" },
  { id: "settings", label: "Settings" },
];

function tabOf(raw: string | null): TabId {
  return TABS.find((tab) => tab.id === raw)?.id ?? "proposals";
}
