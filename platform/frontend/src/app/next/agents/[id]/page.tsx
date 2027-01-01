"use client";

import { Bot } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { listBackLink } from "@/app/next/_parts/my-list";
import {
  agentDetailHref,
  agentPageKindForType,
  isAgentTypeAllowedOnPage,
} from "@/components/agent-pages/agent-page-config";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { useProfile } from "@/lib/agent.query";
import { useParams, useRouter } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { AGENTS_HREF } from "../_parts/agent-links";
import { AgentPage } from "../_parts/agent-page";
import type { Agent } from "../_parts/agent-types";

/** /next: one agent, to read, edit and watch its runs. */
export default function NextAgentDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const query = useProfile(id);
  const agent = query.data ?? null;
  // A refetch that answers "not found" (deleted in another tab) keeps the
  // page on the last copy, so what was typed is not thrown away.
  const held = useRef<Agent | null>(null);
  if (agent) held.current = agent;
  const shown = agent ?? held.current;
  const isGone = !agent && !!held.current && !query.isPending;
  // Deleting it here refetches to "not found" before the list opens; the
  // page waits instead of flashing that.
  const [leaving, setLeaving] = useState(false);

  // Gateways and proxies have their own pages, on the old routes.
  useEffect(() => {
    if (agent && !isAgentTypeAllowedOnPage("agent", agent.agentType)) {
      router.replace(
        agentDetailHref(agentPageKindForType(agent.agentType), agent.id),
      );
    }
  }, [agent, router]);

  if (shown && !leaving && isAgentTypeAllowedOnPage("agent", shown.agentType)) {
    return (
      <AgentPage
        key={shown.id}
        agent={shown}
        isGone={isGone}
        onDeleted={() => {
          setLeaving(true);
          router.push(AGENTS_HREF);
        }}
      />
    );
  }
  if (query.isPending || leaving || shown) return null;
  return (
    <>
      <PageBar back={listBackLink("agents")} />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        {query.isError ? (
          <LoadError
            title="Couldn't load this agent"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : (
          <EmptyCard
            icon={Bot}
            title="Agent not found"
            description="This agent does not exist or is not visible to you. It may have been removed."
          />
        )}
      </div>
    </>
  );
}
