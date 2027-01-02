"use client";

import { Server } from "lucide-react";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PageBar, PageTitle } from "@/components/kit/page-header";
import Link from "@/components/link";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useParams } from "@/lib/navigation";
import { useCoverageEntities } from "@/lib/openappa-coverage.query";
import { coveredCount } from "../../_parts/coverage-bar";
import {
  GUARDRAILS_HREF,
  GuardrailsColumn,
} from "../../_parts/guardrails-page";
import { ServerChatActions, targetOf } from "../../_parts/servers-section";
import { ToolsSection } from "../../_parts/tools-section";

/**
 * /next: one MCP server under Guardrails: how many of its tools a rule
 * covers, and each tool with the rule that judges it.
 */
export default function NextGuardrailsServerPage() {
  const { id } = useParams<{ id: string }>();
  const query = useCoverageEntities({
    type: "mcp_server",
    entityId: id,
    limit: 1,
  });
  const entity = query.data?.data.find((each) => each.id === id) ?? null;
  usePageTitle(entity?.name ?? null);
  const back = { label: "All guardrails", href: GUARDRAILS_HREF };

  if (query.isPending) return <PageBar back={back} />;
  if (query.isLoadingError || !entity) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <PageBar back={back} />
        <GuardrailsColumn>
          {query.isLoadingError ? (
            <LoadError
              title="Couldn't load this MCP server"
              error={query.error}
              onRetry={() => void query.refetch()}
            />
          ) : (
            <EmptyCard
              icon={Server}
              title="This MCP server isn't available"
              description="It was removed, you can't see it, or the link is wrong."
              action={
                <Button asChild>
                  <Link href={GUARDRAILS_HREF}>Back to Guardrails</Link>
                </Button>
              }
            />
          )}
        </GuardrailsColumn>
      </div>
    );
  }
  const covered = coveredCount(entity.rules);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        back={back}
        actions={<ServerChatActions target={targetOf(entity)} />}
      />
      <GuardrailsColumn>
        <PageTitle
          icon={
            <McpCatalogIcon
              icon={entity.icon}
              catalogId={entity.id}
              size={24}
            />
          }
          title={entity.name}
          chips={
            <>
              <Chip>{`${entity.toolCount.toLocaleString()} synced ${entity.toolCount === 1 ? "tool" : "tools"}`}</Chip>
              <Chip>{`${covered.toLocaleString()} covered`}</Chip>
              {entity.rules.notCovered > 0 && (
                <Chip tone="warning">{`${entity.rules.notCovered.toLocaleString()} with no rule`}</Chip>
              )}
            </>
          }
        />
        <ToolsSection catalogId={entity.id} target={targetOf(entity)} />
      </GuardrailsColumn>
    </div>
  );
}
