"use client";

import { UsersRound } from "lucide-react";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { useParams } from "@/lib/navigation";
import { useTeam } from "@/lib/teams/team.query";
import { TEAMS_HREF } from "../_parts/links";
import { TeamPage } from "../_parts/team-page";

/** /next: one page to read and edit a team. */
export default function TeamDetailPage() {
  const { id } = useParams<{ id: string }>();
  const query = useTeam(id);
  if (query.isPending && query.fetchStatus !== "idle") return null;
  if (query.data) return <TeamPage key={query.data.id} team={query.data} />;
  return (
    <>
      <PageBar back={{ label: "Teams", href: TEAMS_HREF }} />
      <div className={PAGE_COLUMN_CLASS}>
        {query.isError ? (
          <LoadError
            title="Couldn't load this team"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : (
          <EmptyCard
            icon={UsersRound}
            title="This team no longer exists"
            description="It was deleted, or the link is wrong."
          />
        )}
      </div>
    </>
  );
}
