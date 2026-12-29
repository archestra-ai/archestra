"use client";

// My AI: the skills and MCP servers in the coding harnesses on the reader's
// computer, as the `archestra` app last reported them. Skills and servers are
// a tab each: they are different things, and what happens to them differs.

import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { Skeleton } from "@/components/ui/skeleton";
import { useSearchParams } from "@/lib/navigation";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { useMyAi } from "./_parts/my-ai.query";
import { computerLine } from "./_parts/my-ai.utils";
import { NothingReported } from "./_parts/nothing-reported";
import { ServersTab } from "./_parts/servers-tab";
import { SkillsTab } from "./_parts/skills-tab";

export default function MyAiPage() {
  const myAi = useMyAi();
  const data = myAi.data;
  const reported = data?.device ? data : null;
  const onServers = useSearchParams().get("tab") === "servers";

  return (
    <PageLayout
      title="My AI"
      description={
        reported &&
        `${computerLine(reported)} · updated ${formatRelativeTimeFromNow(reported.reportedAt)}`
      }
      tabs={
        reported
          ? [
              {
                label: `Skills (${reported.skills.length})`,
                href: "/my-ai",
                selected: !onServers,
              },
              {
                label: `MCP servers (${reported.servers.length})`,
                href: "/my-ai?tab=servers",
                selected: onServers,
              },
            ]
          : []
      }
    >
      {myAi.isPending ? (
        <output aria-label="Loading" className="block">
          <Skeleton className="h-64 rounded-md" />
        </output>
      ) : myAi.isLoadingError ? (
        <QueryLoadError
          title="My AI could not be loaded"
          error={myAi.error}
          onRetry={() => myAi.refetch()}
        />
      ) : !reported ? (
        <NothingReported />
      ) : onServers ? (
        <ServersTab servers={reported.servers} />
      ) : (
        <SkillsTab skills={reported.skills} />
      )}
    </PageLayout>
  );
}
