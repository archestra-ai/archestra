"use client";

// My AI: the MCP servers and skills in the coding harnesses on the reader's
// computer, as the `archestra` app last reported them. The reader's own
// skills are in Skills; each server says what happens to it.

import { QueryLoadError } from "@/components/query-load-error";
import { Skeleton } from "@/components/ui/skeleton";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { useMyAi } from "./_parts/my-ai.query";
import { computerLine } from "./_parts/my-ai.utils";
import { NothingReported } from "./_parts/nothing-reported";
import { ServersTable } from "./_parts/servers-table";
import { SkillsTable } from "./_parts/skills-table";

export default function MyAiPage() {
  usePageTitle("My AI");
  const myAi = useMyAi();
  const data = myAi.data;

  return (
    <div className="mx-auto w-full max-w-7xl px-6 pt-10 pb-16 text-foreground md:px-10 lg:px-14 lg:pt-12">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight text-balance md:text-3xl">
          My AI
        </h1>
        {data?.device && (
          <p className="mt-2 text-sm text-muted-foreground">
            {`${computerLine(data)} · updated ${formatRelativeTimeFromNow(data.reportedAt)}`}
          </p>
        )}
      </header>

      {myAi.isPending ? (
        <output aria-label="Loading" className="mt-8 block space-y-10">
          <Skeleton className="h-48 rounded-2xl" />
          <Skeleton className="h-64 rounded-2xl" />
        </output>
      ) : myAi.isLoadingError ? (
        <QueryLoadError
          className="mt-8"
          title="My AI could not be loaded"
          error={myAi.error}
          onRetry={() => myAi.refetch()}
        />
      ) : !data?.device ? (
        <div className="mt-8">
          <NothingReported />
        </div>
      ) : (
        <div className="mt-8 space-y-10">
          <ServersTable servers={data.servers} />
          <SkillsTable skills={data.skills} />
        </div>
      )}
    </div>
  );
}
