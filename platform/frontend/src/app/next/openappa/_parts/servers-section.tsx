"use client";

import { MessageCirclePlus, MessageCircleQuestion } from "lucide-react";
import { Button } from "@/components/kit/button";
import { FilterBar } from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import { Pagination } from "@/components/kit/pagination";
import { Section } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import {
  TABLE_ROW_ACTION_CLASS,
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Truncate } from "@/components/kit/truncate";
import Link from "@/components/link";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useQueryParamsAdapter } from "@/lib/hooks/use-query-params-adapter";
import type { OpenAppaLaunchTarget } from "@/lib/openappa-chat-prompts";
import {
  type CoverageEntity,
  useCoverageEntities,
} from "@/lib/openappa-coverage.query";
import { cn } from "@/lib/utils/tailwind";
import { ChatButton } from "./chat-button";
import { CoverageBar, coveredCount } from "./coverage-bar";
import { GUARDRAILS_HREF } from "./guardrails-page";

/** The table's own query parameters, so they stay apart from the page's. */
const PARAM_NAMES = {
  page: "entitiesPage",
  pageSize: "entitiesPageSize",
  search: "entitiesSearch",
  sortBy: "entitiesSortBy",
  sortDirection: "entitiesSortDirection",
} as const;

type SortColumn = "name" | "tools";

/** Column widths: the name keeps at least 240px at every card width. */
const COLUMN = {
  coverage: "hidden w-56 @xl:table-cell",
  actions: "w-48",
} as const;

export const serverHref = (id: string) => `${GUARDRAILS_HREF}/servers/${id}`;

/** Every MCP server the reader can see, with how its tools are covered. */
export function ServersSection() {
  const queryParamsAdapter = useQueryParamsAdapter({ paramNames: PARAM_NAMES });
  const {
    searchParams,
    pageIndex,
    pageSize,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams({ queryParamsAdapter });
  const limit = Math.min(pageSize, 100);
  const search = searchParams.get("search") ?? "";
  const rawSort = searchParams.get("sortBy");
  const sortBy: SortColumn = rawSort === "tools" ? "tools" : "name";
  const desc = searchParams.get("sortDirection") === "desc";
  const entities = useCoverageEntities({
    search: search || undefined,
    type: "mcp_server",
    sortBy,
    sortDirection: desc ? "desc" : "asc",
    limit,
    offset: pageIndex * limit,
  });
  const sort = (column: SortColumn) =>
    ({
      direction: sortBy === column ? (desc ? "desc" : "asc") : null,
      onSort: (direction: "asc" | "desc") =>
        updateQueryParams({
          sortBy: column,
          sortDirection: direction,
          page: "1",
        }),
    }) as const;
  const rows = entities.data?.data ?? [];
  const total = entities.data?.pagination.total ?? 0;
  const loading = entities.isPending;

  return (
    <Section title="MCP servers">
      <FilterBar
        search={{
          value: search,
          onChange: (value) =>
            updateQueryParams({ search: value || null, page: "1" }),
          placeholder: "Search MCP servers",
          loading: entities.isFetching,
        }}
        categories={[]}
      />
      {entities.isLoadingError ? (
        <LoadError
          title="Couldn't load MCP servers"
          error={entities.error}
          onRetry={() => void entities.refetch()}
        />
      ) : (
        <TableCard>
          {(loading || rows.length > 0) && (
            <Table>
              <TableHeader>
                <Th sort={sort("name")}>Name</Th>
                <Th className={COLUMN.coverage} sort={sort("tools")}>
                  Tool coverage
                </Th>
                <Th className={COLUMN.actions}>
                  <span className="sr-only">Actions</span>
                </Th>
              </TableHeader>
              <TableBody>
                {loading
                  ? [0, 1, 2].map((index) => (
                      <Tr key={index}>
                        <Td colSpan={3}>
                          <Skeleton className="h-5 w-1/2" />
                        </Td>
                      </Tr>
                    ))
                  : rows.map((entity) => (
                      <ServerRow key={entity.id} entity={entity} />
                    ))}
              </TableBody>
            </Table>
          )}
          {!loading && rows.length === 0 && (
            <TableEmpty
              title={search ? "No MCP server matches" : "No MCP servers"}
              description={
                search
                  ? "Try another search."
                  : "MCP servers show here once they're installed."
              }
              action={
                search && (
                  <Button
                    type="button"
                    onClick={() =>
                      updateQueryParams({ search: null, page: "1" })
                    }
                  >
                    Clear search
                  </Button>
                )
              }
            />
          )}
          <Pagination
            total={total}
            pageIndex={pageIndex}
            pageSize={limit}
            onChange={setPagination}
            noun="MCP servers"
          />
        </TableCard>
      )}
    </Section>
  );
}

function ServerRow({ entity }: { entity: CoverageEntity }) {
  const covered = coveredCount(entity.rules);
  const low = entity.toolCount > 0 && covered * 2 < entity.toolCount;
  const target = targetOf(entity);
  return (
    <Tr className="relative">
      <Td>
        <Link
          href={serverHref(entity.id)}
          className="flex min-w-0 items-center gap-2 font-medium text-strong outline-none after:absolute after:inset-0 after:content-[''] focus-visible:underline"
        >
          <McpCatalogIcon icon={entity.icon} catalogId={entity.id} size={16} />
          <Truncate>{entity.name}</Truncate>
        </Link>
      </Td>
      <Td className={COLUMN.coverage}>
        <div className="flex flex-col gap-1">
          <CoverageBar
            counts={entity.rules}
            total={entity.toolCount}
            className="relative"
          />
          <span
            className={cn(
              "text-xs tabular-nums",
              low ? "text-warning" : "text-muted-foreground",
            )}
          >
            {`${covered.toLocaleString()} of ${entity.toolCount.toLocaleString()} covered`}
          </span>
        </div>
      </Td>
      <Td actions className={COLUMN.actions}>
        <div
          className={cn(
            "relative flex justify-end gap-2",
            TABLE_ROW_ACTION_CLASS,
          )}
        >
          <ServerChatActions target={target} size="sm" />
        </div>
      </Td>
    </Tr>
  );
}

/** Explain and Improve for one MCP server, each opening a chat scoped to it. */
export function ServerChatActions({
  target,
  size = "md",
}: {
  target: OpenAppaLaunchTarget;
  size?: "sm" | "md";
}) {
  return (
    <>
      <ChatButton
        size={size}
        subject={{ kind: "prompt", promptKey: "explainPolicy", target }}
        permissions={{ mcpRegistry: ["read"] }}
        aria-label={`Explain in chat: ${target.tool ?? target.name}`}
      >
        <MessageCircleQuestion aria-hidden />
        <span>Explain</span>
      </ChatButton>
      <ChatButton
        size={size}
        subject={{ kind: "prompt", promptKey: "improveCoverage", target }}
        permissions={{ mcpRegistry: ["read"] }}
        aria-label={`Improve in chat: ${target.tool ?? target.name}`}
      >
        <MessageCirclePlus aria-hidden />
        <span>Improve</span>
      </ChatButton>
    </>
  );
}

export function targetOf(entity: CoverageEntity): OpenAppaLaunchTarget {
  return { kind: entity.type, id: entity.id, name: entity.name };
}
