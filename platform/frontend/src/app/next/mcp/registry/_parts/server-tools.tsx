"use client";

import { parseFullToolName } from "@archestra/shared";
import { useQueryClient } from "@tanstack/react-query";
import { RefreshCw, ShieldCheck, Wrench } from "lucide-react";
import { useState } from "react";
import { useTestConnectionTarget } from "@/app/mcp/registry/_parts/catalog-setup-wizard";
import type { CatalogItem } from "@/app/mcp/registry/_parts/mcp-server-card";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { EmptyCard } from "@/components/kit/empty-card";
import { FilterBar } from "@/components/kit/filter-bar";
import { Pagination } from "@/components/kit/pagination";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { Skeleton } from "@/components/kit/skeleton";
import { Tooltip } from "@/components/kit/tooltip";
import Link from "@/components/link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";
import { useReloadMcpServerTools } from "@/lib/mcp/mcp-server.query";
import { batteryMatchesQueryKey } from "@/lib/openappa-batteries.query";
import {
  type ToolWithAssignmentsData,
  useToolsWithAssignments,
} from "@/lib/tools/tool.query";

/**
 * The tools this server gives agents, one row each; a row opens to its
 * parameters. Refresh asks the live server again.
 */
export function ServerTools({
  item,
  rulesHref,
  inspectorHref,
}: {
  item: CatalogItem;
  /** Where the server's guardrails are edited, for who may edit them. */
  rulesHref: string | null;
  inspectorHref: string | null;
}) {
  const [query, setQuery] = useState("");
  const search = useDebouncedValue(query.trim(), 250);
  const [page, setPage] = useState({ pageIndex: 0, pageSize: 50 });
  const { data, isPending } = useToolsWithAssignments({
    pagination: {
      limit: page.pageSize,
      offset: page.pageIndex * page.pageSize,
    },
    sorting: { sortBy: "name", sortDirection: "asc" },
    filters: {
      origin: item.id,
      search: search || undefined,
      // The built-in server's tools are the platform's own. Left out rather
      // than false: the API reads any value in the query as true.
      excludeArchestraTools: item.serverType === "builtin" ? undefined : true,
    },
  });
  const tools = data?.data ?? [];
  const total = data?.pagination.total ?? 0;
  const refresh =
    item.serverType === "builtin" ? null : <RefreshTools item={item} />;

  if (!isPending && total === 0 && !search) {
    return (
      <EmptyCard
        icon={Wrench}
        title="No tools yet"
        description="Tools show here once the server is connected."
        action={refresh}
      />
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <FilterBar
        search={{
          value: query,
          onChange: (value) => {
            setQuery(value);
            setPage((current) => ({ ...current, pageIndex: 0 }));
          },
          placeholder: "Search tools",
        }}
        categories={[]}
        trailing={
          <>
            {rulesHref && (
              <Button asChild>
                <Link href={rulesHref}>
                  <ShieldCheck />
                  <span>Edit guardrails</span>
                </Link>
              </Button>
            )}
            {inspectorHref && (
              <Button asChild>
                <Link href={inspectorHref}>Try in Inspector</Link>
              </Button>
            )}
            {refresh}
          </>
        }
      />
      {isPending ? (
        <div className="flex flex-col gap-2" aria-busy>
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : (
        <RowList empty="No tools match.">
          {tools.map((tool) => (
            <ToolRow key={tool.id} tool={tool} />
          ))}
        </RowList>
      )}
      <div className="@container">
        <Pagination
          total={total}
          noun="tools"
          pageSizes={[50, 100]}
          {...page}
          onChange={setPage}
        />
      </div>
    </div>
  );
}

// ===

/** Refreshing needs a live connection, and the right to make one. */
function RefreshTools({ item }: { item: CatalogItem }) {
  const queryClient = useQueryClient();
  const { target } = useTestConnectionTarget(item);
  const reload = useReloadMcpServerTools();
  const { data: allowed } = useHasPermissions({
    mcpServerInstallation: ["create"],
  });
  if (!allowed) return null;
  const reason = target ? null : "Connect this server first";
  return (
    <Tooltip content={reason}>
      <Button
        type="button"
        disabled={reload.isPending}
        aria-disabled={reason ? true : undefined}
        className={reason ? "opacity-50" : undefined}
        onClick={() => {
          if (!target) return;
          reload.mutate(
            { id: target.id, name: item.name, catalogId: item.id },
            {
              // A sync attaches the batteries the server stands for.
              onSuccess: () =>
                queryClient.invalidateQueries({
                  queryKey: batteryMatchesQueryKey(item.id),
                }),
            },
          );
        }}
      >
        <RefreshCw className={reload.isPending ? "animate-spin" : undefined} />
        <span>Refresh tools</span>
      </Button>
    </Tooltip>
  );
}

/** What the server says about a tool (MCP annotations), when true. */
const HINTS = [
  { key: "readOnlyHint", label: "Read-only", tone: "neutral" },
  { key: "destructiveHint", label: "Destructive", tone: "destructive" },
  { key: "idempotentHint", label: "Idempotent", tone: "neutral" },
  { key: "openWorldHint", label: "Open world", tone: "neutral" },
] as const;

function ToolRow({ tool }: { tool: ToolWithAssignmentsData }) {
  // Names carry the server's name in front; here it is always the same one.
  const name = tool.catalogId
    ? parseFullToolName(tool.name).toolName || tool.name
    : tool.name;
  const hints = HINTS.filter(({ key }) => tool.annotations?.[key] === true);
  return (
    <RowListItem
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate font-mono">{name}</span>
          {hints.map(({ key, label, tone }) => (
            <Chip key={key} tone={tone}>
              {label}
            </Chip>
          ))}
        </span>
      }
      description={
        tool.description ? (
          <span className="min-w-0 truncate">{tool.description}</span>
        ) : undefined
      }
      details={<ToolDetails tool={tool} />}
      detailsLabel={name}
    />
  );
}

function ToolDetails({ tool }: { tool: ToolWithAssignmentsData }) {
  const [showJson, setShowJson] = useState(false);
  const schema = (tool.parameters ?? {}) as {
    properties?: Record<string, { type?: unknown; description?: unknown }>;
    required?: unknown;
  };
  const parameters = Object.entries(schema.properties ?? {});
  const required: unknown[] = Array.isArray(schema.required)
    ? schema.required
    : [];
  return (
    <div className="flex flex-col gap-3 text-sm">
      {tool.description && (
        <p className="whitespace-pre-wrap text-pretty">{tool.description}</p>
      )}
      {parameters.length === 0 ? (
        <p className="text-muted-foreground">Takes no parameters</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {parameters.map(([name, parameter]) => (
            <li key={name}>
              <span className="font-mono font-medium">{name}</span>{" "}
              <span className="text-muted-foreground">
                {[
                  typeof parameter?.type === "string" ? parameter.type : null,
                  ...(required.includes(name) ? ["required"] : []),
                ]
                  .filter(Boolean)
                  .join(", ")}
              </span>
              {typeof parameter?.description === "string" && (
                <p className="text-xs text-muted-foreground">
                  {parameter.description}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      <div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="-ml-2"
          aria-expanded={showJson}
          onClick={() => setShowJson((value) => !value)}
        >
          {showJson ? "Hide JSON" : "Show JSON"}
        </Button>
        {showJson && (
          <pre className="mt-2 max-h-72 overflow-auto font-mono text-xs">
            {JSON.stringify(
              {
                name: tool.name,
                description: tool.description,
                inputSchema: tool.parameters,
                annotations: tool.annotations ?? null,
              },
              null,
              2,
            )}
          </pre>
        )}
      </div>
    </div>
  );
}
