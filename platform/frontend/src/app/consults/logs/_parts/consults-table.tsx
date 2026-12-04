"use client";

import { ArrowLeftRight, Layers, Megaphone } from "lucide-react";
import { useCallback, useMemo } from "react";
import { z } from "zod";
import { useLogsHeaderAction } from "@/app/_parts/logs-section-layout";
import { type AgentKind, agentKindOf } from "@/app/llm/logs/_parts/agent-cell";
import { yellHref } from "@/app/openappa/_parts/yell-row";
import { AgentSelector } from "@/components/agent-selector";
import {
  CollectionFilters,
  FilterBar,
  FilterSelect,
  filterControlClass,
} from "@/components/filter-bar";
import { QueryLoadError } from "@/components/query-load-error";
import { SearchInput } from "@/components/search-input";
import { TimeRangePicker } from "@/components/time-range-picker/time-range-picker";
import { DataTable } from "@/components/ui/data-table";
import { UserFilterSelect } from "@/components/user-client-filter-selects";
import { DEFAULT_TABLE_LIMIT } from "@/consts";
import { useAgentOptionsByIds } from "@/lib/agent-options.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useCursorPagination } from "@/lib/hooks/use-cursor-pagination";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useDateTimeRangePicker } from "@/lib/hooks/use-date-time-range-picker";
import { useRouter } from "@/lib/navigation";
import { useResolveOpenAppaYell } from "@/lib/openappa-yells.query";
import {
  type ExternalConsultOutcome,
  type ExternalConsultSource,
  type GuardrailEventFilters,
  useExternalConsultSources,
  useGuardrailEvents,
} from "@/lib/openappa/external-consults.query";
import { backendLabel } from "./consult-columns";
import { toConsultView } from "./consult-details";
import { ALL_OUTCOMES, OUTCOME_LABEL } from "./consult-outcome-badge";
import {
  buildGuardrailLogColumns,
  type GuardrailLogRow,
} from "./guardrail-log-columns";

export function ConsultsTable() {
  const { searchParams, updateQueryParams: updateUrlParams } =
    useDataTableQueryParams();
  const cursorPagination = useCursorPagination({
    defaultPageSize: DEFAULT_TABLE_LIMIT,
  });
  const router = useRouter();

  const dateTimePicker = useDateTimeRangePicker({
    startDateFromUrl: searchParams.get("startDate"),
    endDateFromUrl: searchParams.get("endDate"),
    onDateRangeChange: useCallback(
      ({ startDate, endDate }) => {
        updateUrlParams({ startDate, endDate });
      },
      [updateUrlParams],
    ),
  });
  // Every log page keeps its time range in the header's top-right corner.
  const timeRangePicker = useMemo(
    () => (
      <TimeRangePicker
        value={dateTimePicker.range}
        onChange={dateTimePicker.setRange}
        onClear={dateTimePicker.clearDateRange}
      />
    ),
    [
      dateTimePicker.range,
      dateTimePicker.setRange,
      dateTimePicker.clearDateRange,
    ],
  );
  useLogsHeaderAction(timeRangePicker);

  const type = parseType(searchParams.get("type"));
  const agentFilter = parseAgentId(searchParams.get("agentId"));
  const userFilter = searchParams.get("userId") || ALL_VALUE;
  const filters: GuardrailEventFilters = {
    type: type === ALL_VALUE ? undefined : type,
    // A yell's agent, user and state, and a consult's outcome, apply only
    // once the list holds that one kind; the source applies unless it holds
    // only yells. Each filter shows exactly when it applies.
    agentId:
      type === "yell" && agentFilter !== ALL_VALUE ? agentFilter : undefined,
    userId:
      type === "yell" && userFilter !== ALL_VALUE ? userFilter : undefined,
    search: searchParams.get("search") || undefined,
    externalName:
      type === "yell"
        ? undefined
        : searchParams.get("externalName") || undefined,
    outcome:
      type === "consult"
        ? parseOutcome(searchParams.get("outcome"))
        : undefined,
    yellStatus:
      type === "yell"
        ? parseYellStatus(searchParams.get("yellStatus"))
        : undefined,
    from: dateTimePicker.startDateParam,
    to: dateTimePicker.endDateParam,
  };
  const { data: canResolve } = useHasPermissions({ guardrailsLog: ["read"] });
  const { data: canSeeAllLogs } = useHasPermissions({
    guardrailsLog: ["admin"],
  });
  const { data: sources } = useExternalConsultSources();
  const appName = useAppName();
  const sourceOptions = useMemo(
    () =>
      buildSourceOptions({
        sources: sources ?? [],
        selected: filters.externalName,
        appName,
      }),
    [sources, filters.externalName, appName],
  );
  const resolve = useResolveOpenAppaYell();

  const {
    data: response,
    isFetching,
    isLoadingError,
    refetch,
  } = useGuardrailEvents({
    filters,
    limit: cursorPagination.pageSize,
    cursor: cursorPagination.cursor,
  });

  const rows = useMemo(
    () =>
      (response?.data ?? []).map((event): GuardrailLogRow =>
        event.type === "consult"
          ? {
              kind: "consult",
              id: event.consult.id,
              view: toConsultView(event.consult),
            }
          : { kind: "yell", id: event.yell.id, yell: event.yell },
      ),
    [response],
  );
  const { mutate: resolveYell, isPending: resolving } = resolve;
  // Only yells name an agent, so a consults-only list has no agent column.
  const { data: yellAgents } = useAgentOptionsByIds({
    ids: rows.flatMap((row) =>
      row.kind === "yell" && row.yell.agent ? [row.yell.agent.id] : [],
    ),
  });
  // A source or an outcome leaves yells out too, so only consults are listed.
  const consultsOnly =
    type === "consult" ||
    filters.externalName !== undefined ||
    filters.outcome !== undefined;
  const agentKinds = useMemo(
    () =>
      consultsOnly
        ? undefined
        : new Map<string, AgentKind>(
            (yellAgents ?? []).map((agent) => [
              agent.id,
              agentKindOf(agent.agentType),
            ]),
          ),
    [consultsOnly, yellAgents],
  );
  const columns = useMemo(
    () =>
      buildGuardrailLogColumns({
        maxMs: Math.max(
          1,
          ...rows.map((row) =>
            row.kind === "consult" ? (row.view.consult.durationMs ?? 0) : 0,
          ),
        ),
        canResolve: canResolve === true,
        resolving,
        onResolve: (yell) =>
          resolveYell({ id: yell.id, resolved: !yell.resolvedAt }),
        agentKinds,
      }),
    [rows, canResolve, resolving, resolveYell, agentKinds],
  );
  const paginationMeta = response?.pagination;

  const hasFilters = Object.values(filters).some(
    (value) => value !== undefined,
  );

  const clearFilters = useCallback(() => {
    dateTimePicker.clearDateRange();
    updateUrlParams({
      type: null,
      search: null,
      externalName: null,
      outcome: null,
      yellStatus: null,
      agentId: null,
      userId: null,
      startDate: null,
      endDate: null,
    });
  }, [dateTimePicker, updateUrlParams]);

  if (isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load the Guardrails log"
        onRetry={() => refetch()}
      />
    );
  }

  return (
    <div>
      <CollectionFilters>
        <FilterBar
          leading
          onClearFilters={hasFilters ? clearFilters : undefined}
          search={
            <SearchInput
              paramName="search"
              placeholder="Service, session ID or report"
              paginationMode="cursor"
              isLoading={isFetching}
            />
          }
        >
          <FilterSelect
            value={type}
            onValueChange={(value) => {
              updateUrlParams({
                type: value === ALL_VALUE ? null : value,
                // A filter that the new type hides is dropped with it.
                ...(value !== "consult" ? { outcome: null } : {}),
                ...(value === "yell" ? { externalName: null } : {}),
                ...(value !== "yell"
                  ? { yellStatus: null, agentId: null, userId: null }
                  : {}),
              });
            }}
            ariaLabel="Record type"
            placeholder="Filter by type"
            showSearch={false}
            items={TYPE_OPTIONS}
            inactiveValue={ALL_VALUE}
          />
          {type !== "yell" && (
            <FilterSelect
              value={
                filters.externalName === undefined
                  ? ALL_VALUE
                  : sourceValue(filters.externalName)
              }
              onValueChange={(value) => {
                updateUrlParams({
                  externalName: value.startsWith(SOURCE_PREFIX)
                    ? value.slice(SOURCE_PREFIX.length)
                    : null,
                  yellStatus: null,
                  agentId: null,
                  userId: null,
                });
              }}
              ariaLabel="Source"
              placeholder="Filter by source"
              searchPlaceholder="Search sources..."
              items={sourceOptions}
              inactiveValue={ALL_VALUE}
            />
          )}
          {type === "consult" && (
            <FilterSelect
              value={filters.outcome ?? ALL_VALUE}
              onValueChange={(value) => {
                updateUrlParams({
                  outcome: value === ALL_VALUE ? null : value,
                  yellStatus: null,
                  agentId: null,
                  userId: null,
                });
              }}
              placeholder="Filter by consult outcome"
              items={OUTCOME_OPTIONS}
              inactiveValue={ALL_VALUE}
            />
          )}
          {type === "yell" && (
            <AgentSelector
              mode="single"
              flat
              compactTrigger
              remote={{ filters: { excludeBuiltIn: false } }}
              value={agentFilter}
              onValueChange={(value) =>
                updateUrlParams({
                  agentId: value === ALL_VALUE ? null : value,
                  outcome: null,
                  externalName: null,
                })
              }
              sentinelOption={{ value: ALL_VALUE, label: "All Agents" }}
              placeholder="Filter by Agent"
              searchPlaceholder="Search agents…"
              emptyMessage="No agents found."
              className={filterControlClass({
                active: agentFilter !== ALL_VALUE,
              })}
            />
          )}
          {type === "yell" && canSeeAllLogs && (
            <UserFilterSelect
              value={userFilter}
              onValueChange={(value) =>
                updateUrlParams({
                  userId: value === ALL_VALUE ? null : value,
                  outcome: null,
                  externalName: null,
                })
              }
              source="members"
            />
          )}
          {type === "yell" && (
            <FilterSelect
              value={filters.yellStatus ?? ALL_VALUE}
              onValueChange={(value) => {
                updateUrlParams({
                  yellStatus: value === ALL_VALUE ? null : value,
                  outcome: null,
                  externalName: null,
                });
              }}
              ariaLabel="Yell status"
              placeholder="Filter by yell status"
              showSearch={false}
              items={YELL_STATUS_OPTIONS}
              inactiveValue={ALL_VALUE}
            />
          )}
        </FilterBar>
      </CollectionFilters>

      <DataTable<GuardrailLogRow, unknown>
        columns={columns}
        fixedWidthColumnIds={["status", "latency", "time"]}
        flexibleColumnIds={["service", "tool"]}
        data={rows}
        getRowId={(row) => `${row.kind}:${row.id}`}
        hideSelectedCount
        cursorPagination={cursorPagination.tableState(paginationMeta)}
        manualPagination
        isLoading={isFetching}
        hasActiveFilters={hasFilters}
        emptyMessage="Nothing recorded yet. Guardrails consults of external services and yells from agents appear here as they happen."
        filteredEmptyMessage="Nothing matches your filters"
        onClearFilters={clearFilters}
        // A consult opens on its own page, which leads on to the session
        // trace it happened in when that session was logged.
        onRowClick={(row, event) => {
          // A yell's shortcuts and actions act on their own.
          if (
            row.kind === "yell" &&
            (event.target as HTMLElement).closest("a, button")
          )
            return;
          router.push(
            row.kind === "consult"
              ? `/consults/logs/${row.id}`
              : yellHref(row.id),
          );
        }}
      />
    </div>
  );
}

// === Internal helpers ===

const ALL_VALUE = "all";

const OUTCOME_OPTIONS = [
  { value: ALL_VALUE, label: "All consult outcomes" },
  ...ALL_OUTCOMES.map((outcome) => ({
    value: outcome,
    label: OUTCOME_LABEL[outcome],
  })),
];

/**
 * "All sources", then each external consults asked, by name, with how it
 * was asked as the Source column shows it. A source picked in the URL that
 * the list lacks still shows as picked.
 */
function buildSourceOptions(params: {
  sources: ExternalConsultSource[];
  selected: string | undefined;
  appName: string;
}) {
  const kinds = new Map<string, string[]>();
  for (const source of params.sources) {
    // Title case, as the Source column's capitalized role reads.
    const role = source.role
      .split("_")
      .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
      .join(" ");
    const kind = `${role} via ${backendLabel(source.backend, params.appName)}`;
    const known = kinds.get(source.externalName) ?? [];
    if (!known.includes(kind)) known.push(kind);
    kinds.set(source.externalName, known);
  }
  if (params.selected && !kinds.has(params.selected))
    kinds.set(params.selected, []);
  return [
    { value: ALL_VALUE, label: "All sources" },
    ...[...kinds].map(([name, kind]) => {
      const hint = kind.join(", ");
      return {
        value: sourceValue(name),
        label: name,
        searchText: `${name} ${hint}`,
        content: (
          <span className="min-w-0">
            <span className="block truncate">{name}</span>
            {hint ? (
              <span className="block truncate text-xs text-muted-foreground">
                {hint}
              </span>
            ) : null}
          </span>
        ),
        selectedContent: <span className="truncate">{name}</span>,
      };
    }),
  ];
}

// A source's option value, which "All sources" cannot collide with even for
// a service named `all`.
const SOURCE_PREFIX = "source:";

function sourceValue(externalName: string) {
  return `${SOURCE_PREFIX}${externalName}`;
}

const TYPE_OPTIONS = [
  {
    value: ALL_VALUE,
    label: "Consults and yells",
    hint: "Everything Guardrails recorded",
    icon: Layers,
  },
  {
    value: "consult",
    label: "Consults",
    hint: "Requests to external services",
    icon: ArrowLeftRight,
  },
  {
    value: "yell",
    label: "Yells",
    hint: "Reports agents raised about blocks",
    icon: Megaphone,
  },
].map(({ icon: Icon, hint, ...option }) => ({
  ...option,
  searchText: `${option.label} ${hint}`,
  content: (
    <span className="flex items-center gap-2.5">
      <Icon className="size-4 shrink-0" />
      <span className="min-w-0">
        <span className="block">{option.label}</span>
        <span className="block truncate text-xs text-muted-foreground">
          {hint}
        </span>
      </span>
    </span>
  ),
  // The trigger keeps to one line.
  selectedContent: (
    <span className="flex items-center gap-2">
      <Icon className="size-4 shrink-0" />
      <span>{option.label}</span>
    </span>
  ),
}));

const YELL_STATUS_OPTIONS = [
  { value: ALL_VALUE, label: "All yell statuses" },
  { value: "unresolved", label: "Unresolved yells" },
  { value: "resolved", label: "Resolved yells" },
];

function parseType(value: string | null) {
  return value === "consult" || value === "yell" ? value : ALL_VALUE;
}

function parseAgentId(value: string | null) {
  const parsed = z.uuid().safeParse(value);
  return parsed.success ? parsed.data : ALL_VALUE;
}

function parseYellStatus(value: string | null) {
  return value === "unresolved" || value === "resolved" ? value : undefined;
}

function parseOutcome(
  value: string | null,
): ExternalConsultOutcome | undefined {
  return ALL_OUTCOMES.find((outcome) => outcome === value);
}
