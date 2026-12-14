"use client";

import { Play } from "lucide-react";
import { useState } from "react";
import {
  CollectionFilters,
  FilterBar,
  FilterSelect,
} from "@/components/filter-bar";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { DreamerAccessFilter } from "./_parts/dreamer-access-filter";
import {
  DreamerHowToSendDialog,
  HowToSendButton,
} from "./_parts/dreamer-help-dialog";
import {
  isRunActive,
  useDreamerRuns,
  useStartDreamerRun,
} from "./_parts/dreamer.query";
import {
  type DreamerAccess,
  parseAccess,
  runLabel,
  serializeAccess,
} from "./_parts/dreamer.utils";
import { InsightsTab } from "./_parts/insights-tab";
import { ProposalsTab } from "./_parts/proposals-tab";
import { RecordsTab } from "./_parts/records-tab";

export default function DreamerPage() {
  const { searchParams, setFilters } = useDataTableQueryParams();
  const { data: canAdmin = false } = useHasPermissions({
    dreamer: ["admin"],
  });
  const runs = useDreamerRuns();
  const startRun = useStartDreamerRun();
  const [howToSend, setHowToSend] = useState(false);

  const tab = tabOf(searchParams.get("tab"));
  const access = parseAccess(searchParams.get("access"), canAdmin);
  const latestRunId = runs.data?.[0]?.id;
  const runId =
    runs.data?.find((run) => run.id === searchParams.get("run"))?.id ??
    latestRunId;
  const runActive = runs.data?.some(isRunActive) ?? false;
  const hasActiveFilters =
    serializeAccess(access) !== null || runId !== latestRunId;
  const clearFilters = () => setFilters({ access: null, run: null });
  const setAccess = (next: DreamerAccess) =>
    setFilters({ access: serializeAccess(next) });

  // Each tab keeps the run and access picked, and starts at its first page.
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
          <HowToSendButton onClick={() => setHowToSend(true)} />
          {canAdmin && (
            <Button
              size="sm"
              disabled={runActive || startRun.isPending || runs.isPending}
              onClick={() => startRun.mutate()}
            >
              <Play className="size-4" />
              <span>Run</span>
            </Button>
          )}
        </div>
      }
    >
      <CollectionFilters>
        <FilterBar leading>
          {tab !== "records" && (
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
          )}
          <DreamerAccessFilter
            access={access}
            canAdmin={canAdmin}
            mineOnly={tab === "records"}
            onChange={setAccess}
          />
        </FilterBar>
      </CollectionFilters>
      {tab !== "records" && runs.isLoadingError && (
        <QueryLoadError
          title="Couldn't load runs"
          onRetry={() => runs.refetch()}
        />
      )}
      {tab === "proposals" && !runs.isLoadingError && (
        <ProposalsTab
          runId={runId}
          access={access}
          ready={runs.isSuccess}
          hasActiveFilters={hasActiveFilters}
          onClearFilters={clearFilters}
        />
      )}
      {tab === "insights" && !runs.isLoadingError && (
        <InsightsTab
          runId={runId}
          access={access}
          ready={runs.isSuccess}
          hasActiveFilters={hasActiveFilters}
          onClearFilters={clearFilters}
        />
      )}
      {tab === "records" && (
        <RecordsTab onHowToSend={() => setHowToSend(true)} />
      )}
      <DreamerHowToSendDialog open={howToSend} onOpenChange={setHowToSend} />
    </PageLayout>
  );
}

// === internal ===

type TabId = "proposals" | "insights" | "records";

const TABS: { id: TabId; label: string }[] = [
  { id: "proposals", label: "Proposals" },
  { id: "insights", label: "Insights" },
  { id: "records", label: "Records" },
];

function tabOf(raw: string | null): TabId {
  return TABS.find((tab) => tab.id === raw)?.id ?? "proposals";
}
