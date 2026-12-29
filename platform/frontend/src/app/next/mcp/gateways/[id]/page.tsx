"use client";

import { useEffect, useRef, useState } from "react";
import { isAgentTypeAllowedOnPage } from "@/components/agent-pages/agent-page-config";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Skeleton } from "@/components/kit/skeleton";
import { useProfile } from "@/lib/agent.query";
import { useParams, useRouter } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { GATEWAYS_HREF } from "../_parts/gateway-links";
import {
  GATEWAY_ICON,
  type Gateway,
  GatewayPage,
} from "../_parts/gateway-page";

/** /next: one page to read and change an MCP gateway. */
export default function NextGatewayRoute() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const query = useProfile(id);
  const gateway = query.data;

  // Hold the last copy: deleted in another tab, the refetch answers null,
  // and dropping the page would throw away what was typed since.
  const held = useRef<Gateway | null>(null);
  if (gateway) held.current = gateway;
  const shown = gateway ?? held.current;
  const isGone = !gateway && !!held.current;
  // A delete from this page refetches to "not found" before the list opens;
  // stay on the skeleton rather than flash a 404.
  const [leaving, setLeaving] = useState(false);

  // An agent opened by a gateway link goes to the agent's own page.
  const wrongType =
    !!gateway && !isAgentTypeAllowedOnPage("mcp_gateway", gateway.agentType);
  useEffect(() => {
    if (wrongType && gateway) {
      router.replace(`/next/agents/${encodeURIComponent(gateway.id)}`);
    }
  }, [wrongType, gateway, router]);

  if (shown && !leaving && !wrongType) {
    return (
      <GatewayPage
        key={shown.id}
        gateway={shown}
        isGone={isGone}
        onDeleted={() => {
          setLeaving(true);
          router.push(GATEWAYS_HREF);
        }}
      />
    );
  }

  return (
    <>
      <PageBar back={{ label: "MCP Gateways", href: GATEWAYS_HREF }} />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        {query.isPending || leaving || wrongType ? (
          <div className="flex flex-col gap-4" aria-busy>
            <Skeleton className="h-10 w-1/2" />
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-32 w-full" />
          </div>
        ) : query.isError ? (
          <LoadError
            title="Couldn't load this MCP gateway"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : (
          <EmptyCard
            icon={GATEWAY_ICON}
            title="MCP Gateway not found"
            description="It was deleted, or the link is wrong."
          />
        )}
      </div>
    </>
  );
}
