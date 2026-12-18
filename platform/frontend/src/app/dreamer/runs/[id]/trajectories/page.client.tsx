"use client";

import { Lock } from "lucide-react";
import { LoadingState } from "@/components/loading";
import { PageBackLink } from "@/components/page-back-link";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { useSearchParams } from "@/lib/navigation";
import { getApiRefusal } from "@/lib/utils/api";
import {
  useDreamerPeople,
  useDreamerRunTrajectories,
  useDreamerRuns,
  useDreamerTrajectory,
} from "../../../_parts/dreamer.query";
import { runStatusLabel } from "../../../_parts/dreamer.utils";
import { ScopeList } from "./_parts/scope-list";
import { TrajectoryTimeline } from "./_parts/trajectory-timeline";
import { pickTrajectory } from "./_parts/trajectory.utils";

export function TrajectoriesPage({ runId }: { runId: string }) {
  const searchParams = useSearchParams();
  const people = useDreamerPeople();
  const runs = useDreamerRuns();
  const admin = people.data?.admin === true;
  const list = useDreamerRunTrajectories({ runId, enabled: admin });
  const picked = list.data
    ? pickTrajectory(list.data, searchParams.get("scope"))
    : undefined;
  const run = runs.data?.find((item) => item.id === runId);
  const title = run ? `Run #${run.seq} · trajectories` : "Run trajectories";

  return (
    <PageLayout
      title={title}
      description={run ? runStatusLabel(run) : undefined}
      backLink={<PageBackLink href="/dreamer">Back to Dreamer</PageBackLink>}
      stackHeaderOnMobile
    >
      {people.isPending ? (
        <LoadingState />
      ) : people.isLoadingError ? (
        <QueryLoadError
          title="Couldn't load the trajectories"
          error={people.error}
          onRetry={() => people.refetch()}
        />
      ) : !admin || getApiRefusal(list.error) === "forbidden" ? (
        <AdminsOnly />
      ) : list.isPending ? (
        <LoadingState />
      ) : list.isLoadingError ? (
        <QueryLoadError
          title="Couldn't load the trajectories"
          error={list.error}
          onRetry={() => list.refetch()}
        />
      ) : list.data.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          This run kept no trajectories.
        </p>
      ) : (
        <div className="grid items-start gap-6 lg:grid-cols-[18rem_minmax(0,1fr)]">
          <div className="lg:sticky lg:top-4 lg:max-h-[calc(100dvh-12rem)] lg:overflow-y-auto">
            <ScopeList
              runId={runId}
              trajectories={list.data}
              selectedId={picked?.id}
              people={people.data.people}
            />
          </div>
          {picked && <SelectedTrajectory id={picked.id} />}
        </div>
      )}
    </PageLayout>
  );
}

// === internal ===

function SelectedTrajectory({ id }: { id: string }) {
  const trajectory = useDreamerTrajectory(id);
  if (trajectory.isPending) return <LoadingState />;
  if (trajectory.isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load the trajectory"
        error={trajectory.error}
        onRetry={() => trajectory.refetch()}
      />
    );
  }
  if (!trajectory.data) {
    return (
      <p className="text-sm text-muted-foreground">This trajectory is gone.</p>
    );
  }
  return <TrajectoryTimeline trajectory={trajectory.data} />;
}

function AdminsOnly() {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Lock />
        </EmptyMedia>
        <EmptyTitle>Trajectories are for dreamer admins</EmptyTitle>
        <EmptyDescription>
          They quote people&apos;s sessions. Ask a dreamer admin if you need
          one.
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}
