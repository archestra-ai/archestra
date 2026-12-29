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
  type NocturneTrajectorySummary,
  isRunActive,
  useNocturnePeople,
  useNocturneRunTrajectories,
  useNocturneRuns,
  useNocturneTrajectory,
} from "../../../_parts/nocturne.query";
import { runStatusLabel } from "../../../_parts/nocturne.utils";
import { ScopeList } from "./_parts/scope-list";
import { TrajectoryTimeline } from "./_parts/trajectory-timeline";
import { pickTrajectory, scopeLabel } from "./_parts/trajectory.utils";

export function TrajectoriesPage({ runId }: { runId: string }) {
  const searchParams = useSearchParams();
  const people = useNocturnePeople();
  const runs = useNocturneRuns();
  const admin = people.data?.admin === true;
  const run = runs.data?.find((item) => item.id === runId);
  const runActive = run !== undefined && isRunActive(run);
  const list = useNocturneRunTrajectories({
    runId,
    enabled: admin,
    runActive,
  });
  const title = run ? `Run #${run.seq} · trajectories` : "Run trajectories";

  return (
    <PageLayout
      title={title}
      description={run ? runStatusLabel(run) : undefined}
      backLink={<PageBackLink href="/nocturne">Back to Nocturne</PageBackLink>}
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
      ) : (
        <RunTrajectories
          runId={runId}
          trajectories={list.data}
          scopeKey={searchParams.get("scope")}
          people={people.data.people}
          runActive={runActive}
        />
      )}
    </PageLayout>
  );
}

// === internal ===

function RunTrajectories({
  runId,
  trajectories,
  scopeKey,
  people,
  runActive,
}: {
  runId: string;
  trajectories: NocturneTrajectorySummary[];
  scopeKey: string | null;
  people: { userId: string; name: string }[];
  runActive: boolean;
}) {
  const pick = pickTrajectory(trajectories, scopeKey);
  if (pick.kind === "empty") {
    return (
      <p className="text-sm text-muted-foreground">
        This run kept no trajectories.
      </p>
    );
  }
  return (
    <div className="grid items-start gap-6 lg:grid-cols-[18rem_minmax(0,1fr)]">
      <div className="lg:sticky lg:top-4 lg:max-h-[calc(100dvh-12rem)] lg:overflow-y-auto">
        <ScopeList
          runId={runId}
          trajectories={trajectories}
          selectedId={pick.kind === "picked" ? pick.trajectory.id : undefined}
          people={people}
          runActive={runActive}
        />
      </div>
      {pick.kind === "picked" ? (
        <SelectedTrajectory id={pick.trajectory.id} runActive={runActive} />
      ) : (
        <p className="text-sm text-muted-foreground">
          This run kept no trajectory for {scopeLabel(pick.scopeKey, people)}.
        </p>
      )}
    </div>
  );
}

function SelectedTrajectory({
  id,
  runActive,
}: {
  id: string;
  runActive: boolean;
}) {
  const trajectory = useNocturneTrajectory({ id, runActive });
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
  return (
    <TrajectoryTimeline trajectory={trajectory.data} runActive={runActive} />
  );
}

function AdminsOnly() {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Lock />
        </EmptyMedia>
        <EmptyTitle>Trajectories are for nocturne admins</EmptyTitle>
        <EmptyDescription>
          They quote people&apos;s sessions. Ask a nocturne admin if you need
          one.
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}
