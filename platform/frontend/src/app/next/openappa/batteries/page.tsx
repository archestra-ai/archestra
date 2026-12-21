"use client";

import { DocsPage, getDocsUrl } from "@archestra/shared";
import {
  BatteryCharging,
  ExternalLink,
  Pencil,
  TriangleAlert,
  Unlink,
} from "lucide-react";
import { useState } from "react";
import {
  BatteryEditDialog,
  type BatteryChanges,
  type BatteryTableRow,
  batteryChanges,
  batteryRow,
  launchBattery,
  useBatteryData,
} from "@/app/openappa/_parts/batteries-panel";
import { BatteryIcon } from "@/app/openappa/_parts/battery-icon";
import {
  BATTERY_ENVIRONMENT_STATUS_GROUP,
  BATTERY_STATUS_GROUPS,
  BATTERY_TABLE_STATUS,
  type BatteryEnvironmentStatus,
  type BatteryStatusGroup,
} from "@/app/openappa/_parts/battery-status";
import {
  batteryEnvironmentStatus,
  batteryEnvironmentStatusHint,
  batteryEnvironmentStatusLabel,
  batteryStatusHint,
  batteryTableStatus,
} from "@/app/openappa/_parts/battery-table-status";
import { Button, PlainButton } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import {
  FilterBar,
  type FilterCategory,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import { Pagination } from "@/components/kit/pagination";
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
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
import Link from "@/components/link";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import {
  type PolicyBattery,
  useRemoveBatteryInclude,
} from "@/lib/openappa-batteries.query";
import { cn } from "@/lib/utils/tailwind";
import { useChatLaunch } from "../_parts/chat-button";
import {
  ENVIRONMENT_PARAM,
  EnvironmentPicker,
  useGuardrailsEnvironment,
} from "../_parts/environment-picker";
import { GUARDRAILS_HREF, GuardrailsPage } from "../_parts/guardrails-page";
import { SyncChip, SyncNotice } from "../_parts/sync-notice";

const ALL = "all";

const COLUMN = {
  status: "hidden w-52 @lg:table-cell",
  actions: "w-20",
} as const;

/**
 * /next: Guardrails batteries, the ready-made rule sets: which the policy
 * includes, what each still needs, and the way into each one. Read for one
 * environment at a time: the built-in one shows the organization's
 * connections, a named one its own or the organization's it follows.
 */
export default function NextGuardrailsBatteriesPage() {
  const { declarations, batteries, catalog, servers, canManage, selfService } =
    useBatteryData();
  const { builtIn, named } = useGuardrailsEnvironment();
  const builtInName = builtIn?.name ?? "the organization's policy";
  const {
    searchParams,
    pageIndex,
    pageSize,
    setFilters,
    setPagination,
    updateQueryParams,
  } = useDataTableQueryParams();
  const search = searchParams.get("search") ?? "";
  const rawStatus = searchParams.get("status");
  const status = BATTERY_STATUS_GROUPS.some((each) => each.value === rawStatus)
    ? (rawStatus as BatteryStatusGroup)
    : ALL;
  // `?battery=<name>` opens that battery, so other pages can link to it.
  const editing = searchParams.get("battery");
  const setEditing = (name: string | null) =>
    updateQueryParams({ battery: name });
  const [removing, setRemoving] = useState<string | null>(null);

  const actions = (
    <Button asChild variant="ghost">
      <a
        href={getDocsUrl(
          DocsPage.PlatformAiToolGuardrailsPolicies,
          "batteries",
        )}
        target="_blank"
        rel="noreferrer"
      >
        <span>About batteries</span>
        <ExternalLink aria-hidden />
      </a>
    </Button>
  );

  if (declarations.isPending || batteries.isPending)
    return (
      <GuardrailsPage tab="batteries" actions={actions}>
        <Skeleton className="h-64 w-full rounded-lg" />
      </GuardrailsPage>
    );
  if (!declarations.data || !batteries.data)
    return (
      <GuardrailsPage tab="batteries" actions={actions}>
        <LoadError
          title="Couldn't load batteries"
          onRetry={() => {
            void declarations.refetch();
            void batteries.refetch();
          }}
        />
      </GuardrailsPage>
    );

  const policy = declarations.data;
  const changes = batteryChanges({
    canManage,
    managedInGithub: policy.managedInGithub,
    selfService,
  });
  const writes = changes === "direct" || changes === "agent";
  const catalogName = (catalogId: string) =>
    catalog.data
      ? (catalog.data.find((entry) => entry.id === catalogId)?.name ??
        "Removed server")
      : "";
  const rows: BatteryTableRow[] = batteries.data.map((summary) =>
    batteryRow(summary, policy),
  );
  const environmentOf = (catalogId: string) =>
    catalog.data?.find((entry) => entry.id === catalogId)?.environmentId;
  const environmentStatusOf = (row: BatteryTableRow) =>
    batteryEnvironmentStatus({
      battery: row.declared,
      environment: named?.id ?? "",
      environmentOf,
    });
  const query = search.trim().toLowerCase();
  const filteredRows = rows.filter(
    (row) =>
      (!query ||
        [
          row.name,
          row.summary?.description ?? "",
          ...(row.summary?.namespaces ?? []),
        ].some((value) => value.toLowerCase().includes(query))) &&
      (status === ALL ||
        (named
          ? BATTERY_ENVIRONMENT_STATUS_GROUP[environmentStatusOf(row)]
          : BATTERY_TABLE_STATUS[batteryTableStatus(row.included)].group) ===
          status),
  );
  const pageCount = Math.max(1, Math.ceil(filteredRows.length / pageSize));
  const page = Math.min(pageIndex, pageCount - 1);
  const pageRows = filteredRows.slice(page * pageSize, (page + 1) * pageSize);
  const filtered = !!query || status !== ALL;
  const clearFilters = () => setFilters({ search: null, status: null });

  const { unusedAliases } = policy;
  const unusedAliasNote = `${
    unusedAliases.length === 1
      ? "One alias in the policy names a battery it does not include"
      : `${unusedAliases.length} aliases in the policy name batteries it does not include`
  }: ${unusedAliases.map((alias) => alias.namespace).join(", ")}.`;

  const statusCategory: FilterCategory = {
    id: "status",
    label: "Status",
    summary:
      BATTERY_STATUS_GROUPS.find((each) => each.value === status)?.label ??
      "All statuses",
    active: status !== ALL,
    onClear: () => setFilters({ status: null }),
    panel: (
      <FilterSingleChoice
        options={[
          { value: ALL, label: "All statuses" },
          ...BATTERY_STATUS_GROUPS,
        ]}
        value={status}
        onChange={(value) =>
          setFilters({ status: value === ALL ? null : value })
        }
      />
    ),
  };

  return (
    <GuardrailsPage tab="batteries" actions={actions}>
      {policy.managedInGithub && <SyncNotice />}
      {writes && servers.data?.length === 0 && (
        <Notice
          tone="info"
          action={
            <Button asChild>
              <Link href="/mcp/registry">Browse MCP servers</Link>
            </Button>
          }
        >
          There is no installed MCP server to attach a battery to yet.
        </Notice>
      )}
      {rows.length === 0 ? (
        <EmptyCard
          icon={BatteryCharging}
          title="No batteries available"
          description="Browse MCP servers to find batteries for your policy."
          action={
            <Button asChild>
              <Link href="/mcp/registry">Browse MCP servers</Link>
            </Button>
          }
        />
      ) : (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <EnvironmentPicker
              value={named?.id ?? null}
              onChange={(id) => setFilters({ [ENVIRONMENT_PARAM]: id })}
            />
            <FilterBar
              className="flex-1"
              search={{
                value: search,
                onChange: (value) => setFilters({ search: value || null }),
                placeholder: "Search batteries",
              }}
              categories={[statusCategory]}
              trailing={
                <span className="ml-auto flex items-center gap-2">
                  {policy.managedInGithub && <SyncChip />}
                  {unusedAliases.length > 0 && (
                    <Tooltip
                      content={`${unusedAliasNote} Click to see it in the policy.`}
                    >
                      <Button asChild variant="ghost" icon>
                        <Link
                          href={`${GUARDRAILS_HREF}/policy?line=${unusedAliases[0].line}`}
                          aria-label={unusedAliasNote}
                          className="text-warning"
                        >
                          <TriangleAlert aria-hidden />
                        </Link>
                      </Button>
                    </Tooltip>
                  )}
                </span>
              }
            />
          </div>
          <section aria-label="Batteries">
            <TableCard>
              {pageRows.length > 0 && (
                <Table>
                  <TableHeader>
                    <Th>Battery</Th>
                    <Th className={COLUMN.status}>Status</Th>
                    {writes && (
                      <Th className={COLUMN.actions}>
                        <span className="sr-only">Actions</span>
                      </Th>
                    )}
                  </TableHeader>
                  <TableBody>
                    {pageRows.map((row) => (
                      <BatteryRow
                        key={row.name}
                        row={row}
                        catalog={catalog.data ?? []}
                        catalogName={catalogName}
                        environment={
                          named
                            ? {
                                name: named.name,
                                builtInName,
                                status: environmentStatusOf(row),
                              }
                            : null
                        }
                        changes={changes}
                        onEdit={() => setEditing(row.name)}
                        onRemove={() => setRemoving(row.name)}
                      />
                    ))}
                  </TableBody>
                </Table>
              )}
              {filteredRows.length === 0 && filtered && (
                <TableEmpty
                  title="No batteries match"
                  description="Try another search or filter."
                  action={
                    <Button type="button" onClick={clearFilters}>
                      Clear filters
                    </Button>
                  }
                />
              )}
              <Pagination
                total={filteredRows.length}
                pageIndex={page}
                pageSize={pageSize}
                onChange={setPagination}
                noun="batteries"
              />
            </TableCard>
          </section>
        </>
      )}
      {editing && (
        <BatteryEditDialog
          // A dialog opened for one environment starts afresh for another.
          key={named?.id ?? ""}
          name={editing}
          environmentId={named?.id ?? null}
          onClose={() => setEditing(null)}
        />
      )}
      <RemoveBatteryDialog name={removing} onClose={() => setRemoving(null)} />
    </GuardrailsPage>
  );
}

// ===

function BatteryRow({
  row,
  catalog,
  catalogName,
  environment,
  changes,
  onEdit,
  onRemove,
}: {
  row: BatteryTableRow;
  catalog: Parameters<typeof BatteryIcon>[0]["catalog"];
  catalogName: (catalogId: string) => string;
  /** The named environment the row is read for; null for the built-in one. */
  environment: RowEnvironment | null;
  changes: BatteryChanges;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const writes = changes === "direct" || changes === "agent";
  const statusCell = environment ? (
    <BatteryEnvironmentStatusChip battery={row.name} {...environment} />
  ) : (
    <BatteryStatus battery={row.included} catalogName={catalogName} />
  );
  return (
    <Tr className="relative">
      <Td className="py-2">
        <PlainButton
          type="button"
          onClick={onEdit}
          className="flex w-full min-w-0 items-center gap-3 text-left outline-none after:absolute after:inset-0 after:content-[''] focus-visible:[&_.battery-name]:underline"
        >
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted">
            <BatteryIcon
              name={row.name}
              bundled={row.summary?.source === "bundled"}
              catalogIds={
                row.summary?.installs.map((install) => install.catalogId) ?? []
              }
              catalog={catalog}
              size={16}
            />
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <Truncate className="battery-name font-medium text-strong">
              {row.name}
            </Truncate>
            {row.summary?.description && (
              <Truncate className="text-xs text-muted-foreground">
                {row.summary.description}
              </Truncate>
            )}
          </span>
        </PlainButton>
        {/* Narrow, the status goes under the name. */}
        <div className="mt-1 pl-10 @lg:hidden">{statusCell}</div>
      </Td>
      <Td className={COLUMN.status}>{statusCell}</Td>
      {writes && (
        <Td actions className={COLUMN.actions}>
          <div
            className={cn(
              "relative flex justify-end gap-1",
              TABLE_ROW_ACTION_CLASS,
            )}
          >
            <Button
              type="button"
              variant="ghost"
              size="sm"
              icon
              aria-label={`Edit ${row.name}`}
              onClick={onEdit}
            >
              <Pencil aria-hidden />
            </Button>
            {/* The organization's policy is where a battery leaves it. */}
            {row.included && !environment && (
              <RemoveButton row={row} changes={changes} onRemove={onRemove} />
            )}
          </div>
        </Td>
      )}
    </Tr>
  );
}

/**
 * Takes the battery out of the policy: directly, or while Git sync owns the
 * policy, by asking the configuration agent for the pull request.
 */
function RemoveButton({
  row,
  changes,
  onRemove,
}: {
  row: BatteryTableRow;
  changes: BatteryChanges;
  onRemove: () => void;
}) {
  const launch = useChatLaunch(
    {
      kind: "battery",
      change: { promptKey: "removeBattery", battery: launchBattery(row) },
    },
    { guardrailsPolicy: ["update"] },
  );
  const label = `Remove ${row.name} from policy`;
  if (changes === "agent") {
    return launch.href ? (
      <Button asChild variant="ghost" size="sm" icon>
        <Link href={launch.href} aria-label={label}>
          <Unlink aria-hidden />
        </Link>
      </Button>
    ) : (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        icon
        aria-label={label}
        aria-disabled
      >
        <Unlink aria-hidden />
      </Button>
    );
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      icon
      aria-label={label}
      onClick={onRemove}
    >
      <Unlink aria-hidden />
    </Button>
  );
}

/** A row's status: muted words when not included, else a chip saying what it needs. */
function BatteryStatus({
  battery,
  catalogName,
}: {
  battery: PolicyBattery | null;
  catalogName: (catalogId: string) => string;
}) {
  const status = batteryTableStatus(battery);
  const { label, group } = BATTERY_TABLE_STATUS[status];
  if (status === "not_configured")
    return <span className="text-sm text-muted-foreground">{label}</span>;
  const chip = (
    <Chip tone={group === "attention" ? "warning" : "success"} dot>
      {label}
    </Chip>
  );
  const hint = batteryStatusHint({ battery, catalogName });
  return hint ? (
    <Tooltip content={hint}>
      <span className="relative inline-flex rounded-md">{chip}</span>
    </Tooltip>
  ) : (
    chip
  );
}

/** How a row reads for a named environment. */
type RowEnvironment = {
  /** The environment's name. */
  name: string;
  /** The built-in environment's name. */
  builtInName: string;
  status: BatteryEnvironmentStatus;
};

/**
 * A row's status for a named environment: muted words when not connected,
 * else a chip; a missing credential says on hover what to do.
 */
function BatteryEnvironmentStatusChip({
  battery,
  name,
  builtInName,
  status,
}: RowEnvironment & {
  /** The battery's name. */
  battery: string;
}) {
  const label = batteryEnvironmentStatusLabel({ status, builtInName });
  if (status === "not_connected")
    return <span className="text-sm text-muted-foreground">{label}</span>;
  const chip = (
    <Chip
      tone={
        status === "credential"
          ? "warning"
          : status === "own"
            ? "success"
            : "muted"
      }
      dot
    >
      {label}
    </Chip>
  );
  const hint = batteryEnvironmentStatusHint({
    status,
    battery,
    environment: name,
  });
  return hint ? (
    <Tooltip content={hint}>
      <span className="relative inline-flex rounded-md">{chip}</span>
    </Tooltip>
  ) : (
    chip
  );
}

function RemoveBatteryDialog({
  name,
  onClose,
}: {
  name: string | null;
  onClose: () => void;
}) {
  const remove = useRemoveBatteryInclude();
  return (
    <ConfirmDialog
      open={name !== null}
      onOpenChange={(open) => !open && onClose()}
      title={`Remove the ${name ?? ""} battery?`}
      description="Its include line leaves the policy, and its rules stop applying to every server it governed."
      confirmLabel="Remove"
      pendingLabel="Removing…"
      isPending={remove.isPending}
      onConfirm={() => {
        if (!name) return;
        // Whatever failed, the refetch shows what is left.
        remove.mutate(name, { onSettled: onClose });
      }}
    />
  );
}
