"use client";

import {
  type archestraApiTypes,
  CONNECTOR_TYPE_LABELS,
  type ConnectorType,
} from "@archestra/shared";
import {
  ArchiveRestore,
  MoreHorizontal,
  Pencil,
  Plug,
  Plus,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { GoogleDriveOAuthResultToast } from "@/app/knowledge/connectors/_parts/gdrive-connection-card";
import { ConnectorTypeIcon } from "@/app/knowledge/knowledge-bases/_parts/connector-icons";
import { CreateConnectorDialog } from "@/app/knowledge/knowledge-bases/_parts/create-connector-dialog";
import { EditConnectorDialog } from "@/app/knowledge/knowledge-bases/_parts/edit-connector-dialog";
import { BulkResourceAccessDialog } from "@/components/bulk-resource-access-dialog";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { Button } from "@/components/kit/button";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import {
  FilterBar,
  type FilterCategory,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import { Notice } from "@/components/kit/notice";
import { Pagination } from "@/components/kit/pagination";
import { SelectionAction, SelectionBar } from "@/components/kit/selection-bar";
import {
  TABLE_ROW_ACTION_CLASS,
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  TableRowSelect,
  TableSelectAll,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
import { LabelTags } from "@/components/label-tags";
import Link from "@/components/link";
import { useAccessFilterCategories } from "@/components/list-filters/access-filter";
import { useLabelsFilterCategory } from "@/components/list-filters/labels-filter";
import { useStatusFilterCategory } from "@/components/list-filters/status-filter";
import {
  adminGateReason,
  PERMANENT_DELETE_LABEL,
} from "@/components/permanent-delete";
import { RESOURCE_ACCESS_FILTER_PARAMS } from "@/components/resource-access-filter";
import { useScopeFilterParams } from "@/components/resource-scope-filter";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { reportBulkOutcome } from "@/lib/bulk-action";
import { useFeature } from "@/lib/config/config.query";
import {
  useConnectorLabelKeys,
  useConnectorLabelValues,
} from "@/lib/entity-labels.query";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useDialogUrlParam } from "@/lib/hooks/use-dialog-url-param";
import {
  iacManagedLockReason,
  useIacManagedLabel,
} from "@/lib/hooks/use-iac-managed-lock";
import { useKnowledgeConnectorCatalog } from "@/lib/integration-overrides";
import {
  useAllMatchingConnectors,
  useBulkDeleteConnectors,
  useConnector,
  useConnectorsPaginated,
  useDeleteConnector,
  useHasLegacySalesforceConnector,
  usePermanentlyDeleteConnector,
  useRestoreConnector,
} from "@/lib/knowledge/connector.query";
import { useIsGlobalAdmin } from "@/lib/organization.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { formatCronSchedule } from "@/lib/utils/format-cron";
import { cn } from "@/lib/utils/tailwind";
import { CONNECTORS_HREF, connectorHref } from "../_parts/knowledge-links";
import {
  EmbeddingRequiredCard,
  KnowledgePage,
  useKnowledgeConfigured,
} from "../_parts/knowledge-page";
import { SyncStatusChip } from "../_parts/sync-status";
import { useRowSelection } from "../_parts/use-row-selection";

type ConnectorItem =
  archestraApiTypes.GetConnectorsResponses["200"]["data"][number];
type ConnectorTypeFilter = NonNullable<
  archestraApiTypes.GetConnectorsData["query"]
>["connectorType"];

/** The types the Type filter offers, as the old list did. */
const CONNECTOR_TYPE_OPTIONS: ConnectorType[] = [
  "jira",
  "confluence",
  "github",
  "gitlab",
  "servicenow",
  "salesforce",
  "perforce",
  "mfiles",
  "web_crawler",
];

/**
 * Columns leave as the card narrows, least useful first, so the name keeps
 * 240px: the schedule, then the document count, then the status.
 */
const COLUMN = {
  status: "w-[168px] hidden @[32rem]:table-cell",
  documents: "w-[104px] hidden @2xl:table-cell",
  schedule: "w-[136px] hidden @[47rem]:table-cell",
  deleted: "w-[144px] hidden @[28rem]:table-cell",
};

/** /next: Knowledge's Connectors, the sources that sync into knowledge bases. */
export default function NextConnectorsPage() {
  const {
    searchParams,
    pageIndex,
    pageSize,
    offset,
    setFilters,
    setPagination,
  } = useDataTableQueryParams();
  const search = searchParams.get("search") || "";
  const typeParam = searchParams.get("connectorType");
  const connectorType = typeParam
    ? (typeParam as ConnectorTypeFilter)
    : undefined;
  const deletedView = searchParams.get("status") === "deleted";
  const labels = searchParams.get("labels") || undefined;
  // The trash lists by deletion, not by access, so the access filters stay off it.
  const { hasActiveScopeFilters, access, sharedWith, owner } =
    useScopeFilterParams();
  const listParams = {
    search: search || undefined,
    labels,
    connectorType,
    status: deletedView ? ("deleted" as const) : undefined,
    ...(deletedView ? {} : { access, sharedWith, owner }),
  };
  const query = useConnectorsPaginated({
    limit: pageSize,
    offset,
    ...listParams,
  });
  const rows = query.data?.data ?? [];
  const total = query.data?.pagination?.total ?? 0;
  const filtered = Boolean(
    search || connectorType || deletedView || labels || hasActiveScopeFilters,
  );
  const clearFilters = () =>
    setFilters({
      search: null,
      connectorType: null,
      status: null,
      labels: null,
      ...Object.fromEntries(
        RESOURCE_ACCESS_FILTER_PARAMS.map((param) => [param, null]),
      ),
    });

  const { ready, configured } = useKnowledgeConfigured();
  const { data: canCreate } = useHasPermissions({
    knowledgeSource: ["create"],
  });
  const { data: canUpdate } = useHasPermissions({
    knowledgeSource: ["update"],
  });
  const { data: canDelete } = useHasPermissions({
    knowledgeSource: ["delete"],
  });
  const admin = useIsGlobalAdmin();
  const iacManagedLabel = useIacManagedLabel();

  // ===== Dialogs =====
  const [creating, setCreating] = useState(false);
  const editId = searchParams.get("edit");
  const { data: editingFromUrl } = useConnector(editId ?? undefined);
  const editDialog = useDialogUrlParam<
    ConnectorItem | archestraApiTypes.GetConnectorResponses["200"]
  >({ paramName: "edit", entityFromUrl: editingFromUrl ?? null });
  const [deleting, setDeleting] = useState<ConnectorItem | null>(null);
  const [purging, setPurging] = useState<ConnectorItem | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [bulkAccess, setBulkAccess] = useState(false);
  const deleteConnector = useDeleteConnector();
  const restore = useRestoreConnector();
  const purge = usePermanentlyDeleteConnector();
  const bulkDelete = useBulkDeleteConnectors();

  // ===== Selection (live connectors only) =====
  const selection = useRowSelection({
    ids: deletedView ? [] : rows.map((connector) => connector.id),
    signature: JSON.stringify(listParams),
  });
  const allMatching = useAllMatchingConnectors(listParams, {
    enabled: selection.allMatching,
  });
  const selected: ConnectorItem[] = selection.allMatching
    ? (allMatching.data ?? [])
    : rows.filter((connector) => selection.isChecked(connector.id));

  // ===== Filters =====
  // M-Files is in beta: deployments that haven't opted in never see the type.
  const mfilesEnabled = useFeature("kbMfilesConnectorEnabled") ?? false;
  const catalog = useKnowledgeConnectorCatalog();
  const typeOptions = CONNECTOR_TYPE_OPTIONS.filter(
    (type) => (type !== "mfiles" || mfilesEnabled) && !catalog.isHidden(type),
  );
  const typeLabel = (type: string) =>
    CONNECTOR_TYPE_LABELS[type as ConnectorType] ?? type;
  const accessCategories = useAccessFilterCategories({
    resource: "knowledgeConnector",
    visible: !deletedView,
    onChange: (updates) => setFilters(updates),
  });
  const typeCategory: FilterCategory = {
    id: "type",
    label: "Type",
    summary: connectorType ? typeLabel(connectorType) : "All types",
    active: !!connectorType,
    onClear: () => setFilters({ connectorType: null }),
    panel: (
      <FilterSingleChoice
        options={[
          { value: "all", label: "All types" },
          ...typeOptions.map((type) => ({
            value: type,
            label: typeLabel(type),
          })),
        ]}
        value={connectorType ?? "all"}
        onChange={(value) =>
          setFilters({ connectorType: value === "all" ? null : value })
        }
      />
    ),
  };
  const statusCategory = useStatusFilterCategory({
    value: deletedView ? "deleted" : "active",
    deletePermission: { knowledgeSource: ["delete"] },
    onChange: (value) =>
      setFilters({ status: value === "deleted" ? "deleted" : null }),
  });
  const labelsCategory = useLabelsFilterCategory({
    labelsParam: labels,
    useLabelKeys: useConnectorLabelKeys,
    useLabelValues: useConnectorLabelValues,
    onChange: (next) => setFilters({ labels: next }),
  });

  const nothingYet =
    query.isSuccess && rows.length === 0 && !filtered && total === 0;
  const blocked = ready && !configured;
  const lockedReason = (connector: ConnectorItem) =>
    iacManagedLockReason(connector.labels, iacManagedLabel);

  return (
    <KnowledgePage
      tab="connectors"
      actions={
        <>
          <ResourceListActions resource="knowledgeConnector" />
          {ready && configured && (
            <CreateButton
              canCreate={canCreate}
              onClick={() => setCreating(true)}
            />
          )}
        </>
      }
    >
      <GoogleDriveOAuthResultToast />
      {blocked ? (
        <EmbeddingRequiredCard />
      ) : query.isLoadingError ? (
        <LoadError
          title="Couldn't load your connectors"
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : nothingYet ? (
        <EmptyCard
          icon={Plug}
          title="No connectors yet"
          description="A connector syncs documents from a source such as Confluence, Jira, GitHub, Google Drive or a website into knowledge bases, on a schedule."
          action={
            canCreate && configured ? (
              <Button
                type="button"
                variant="primary"
                onClick={() => setCreating(true)}
              >
                <Plus />
                <span>Create connector</span>
              </Button>
            ) : undefined
          }
        />
      ) : (
        query.isSuccess && (
          <section aria-label="Connectors" className="flex flex-col gap-3">
            <SalesforceAuthMigrationNotice />
            <FilterBar
              search={{
                value: search,
                onChange: (value) => setFilters({ search: value || null }),
                placeholder: "Search connectors",
                loading: query.isFetching,
              }}
              categories={[
                ...accessCategories,
                typeCategory,
                statusCategory,
                labelsCategory,
              ]}
              trailing={
                <SelectionBar
                  count={selected.length}
                  onClear={selection.clear}
                  selectAllMatching={{
                    total,
                    active: selection.allMatching,
                    pageFullySelected: selection.pageFullySelected,
                    onSelectAll: selection.selectAllMatching,
                  }}
                >
                  {canUpdate && (
                    <SelectionAction
                      disabled={allMatching.isFetching}
                      onClick={() => setBulkAccess(true)}
                    >
                      Add access
                    </SelectionAction>
                  )}
                  {canDelete && (
                    <SelectionAction
                      destructive
                      disabled={bulkDelete.isPending || allMatching.isFetching}
                      onClick={() => setBulkDeleting(true)}
                    >
                      <Trash2 />
                      <span>Delete</span>
                    </SelectionAction>
                  )}
                </SelectionBar>
              }
            />
            <TableCard>
              {rows.length > 0 && (
                <Table>
                  <TableHeader>
                    <Th>
                      <div className="flex items-center gap-2">
                        {!deletedView && (
                          <TableSelectAll
                            label="Select all connectors on this page"
                            checked={
                              selection.pageFullySelected
                                ? true
                                : selection.pageSomeSelected
                                  ? "indeterminate"
                                  : false
                            }
                            anySelected={selection.anySelected}
                            onCheckedChange={selection.checkPage}
                          />
                        )}
                        <span>Name</span>
                      </div>
                    </Th>
                    {deletedView ? (
                      <Th className={COLUMN.deleted}>Deleted</Th>
                    ) : (
                      <>
                        <Th className={COLUMN.status}>Last sync</Th>
                        <Th align="end" className={COLUMN.documents}>
                          Documents
                        </Th>
                        <Th className={COLUMN.schedule}>Schedule</Th>
                      </>
                    )}
                    <Th className="w-[96px] pr-4">
                      <span className="sr-only">Actions</span>
                    </Th>
                  </TableHeader>
                  <TableBody>
                    {rows.map((connector) =>
                      deletedView ? (
                        <DeletedRow
                          key={connector.id}
                          connector={connector}
                          canRestore={canDelete === true}
                          adminReason={adminGateReason(admin)}
                          onRestore={() => restore.mutate(connector.id)}
                          onPurge={() => setPurging(connector)}
                        />
                      ) : (
                        <ConnectorRow
                          key={connector.id}
                          connector={connector}
                          checked={selection.isChecked(connector.id)}
                          anySelected={selection.anySelected}
                          lockedReason={lockedReason(connector)}
                          canUpdate={canUpdate === true}
                          canDelete={canDelete === true}
                          onShift={selection.setShift}
                          onCheck={(on) => selection.check(connector.id, on)}
                          onEdit={() => editDialog.open(connector)}
                          onDelete={() => setDeleting(connector)}
                        />
                      ),
                    )}
                  </TableBody>
                </Table>
              )}
              {rows.length === 0 && (
                <TableEmpty
                  title={
                    deletedView
                      ? "No deleted connectors"
                      : "No connectors match your filters"
                  }
                  description="Try another search or filter."
                  action={
                    <Button type="button" onClick={clearFilters}>
                      Clear filters
                    </Button>
                  }
                />
              )}
              <Pagination
                total={total}
                pageIndex={pageIndex}
                pageSize={pageSize}
                onChange={setPagination}
                noun="connectors"
              />
            </TableCard>
          </section>
        )
      )}

      <CreateConnectorDialog open={creating} onOpenChange={setCreating} />
      {editDialog.entity && (
        <EditConnectorDialog
          connector={editDialog.entity}
          open
          onOpenChange={(open) => !open && editDialog.close()}
        />
      )}
      {bulkAccess && (
        <BulkResourceAccessDialog
          resource="knowledgeConnector"
          items={selected}
          open
          onOpenChange={setBulkAccess}
          onApplied={selection.clear}
        />
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete ${deleting?.name ?? "connector"}?`}
        description="Its stored credential is revoked and syncing stops. An admin can restore it from Deleted, after which it must be signed in again and turned back on."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        isPending={deleteConnector.isPending}
        onConfirm={async () => {
          if (!deleting) return;
          const result = await deleteConnector.mutateAsync(deleting.id);
          if (result) setDeleting(null);
        }}
      />
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selected.length} ${selected.length === 1 ? "connector" : "connectors"}?`}
        description="Their documents stop being searchable and their stored credentials are revoked; a restored connector comes back off and signs in again."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        isPending={bulkDelete.isPending}
        onConfirm={() =>
          bulkDelete.mutate(selected, {
            onSuccess: (outcome) => {
              reportBulkOutcome({
                outcome,
                verb: "Deleted",
                failureVerb: "delete",
                noun: "connector",
              });
              setBulkDeleting(false);
              if (outcome.failed.length === 0) selection.clear();
            },
          })
        }
      />
      <ConfirmDialog
        open={purging !== null}
        onOpenChange={(open) => !open && setPurging(null)}
        title={`Delete ${purging?.name ?? "connector"} permanently?`}
        description="Its synced documents, run history and access mappings go with it, and nothing recovers them."
        confirmLabel={PERMANENT_DELETE_LABEL}
        pendingLabel="Deleting…"
        isPending={purge.isPending}
        onConfirm={async () => {
          if (!purging) return;
          const ok = await purge.mutateAsync(purging.id);
          if (ok) setPurging(null);
        }}
      />
    </KnowledgePage>
  );
}

function CreateButton({
  canCreate,
  onClick,
}: {
  canCreate: boolean | undefined;
  onClick: () => void;
}) {
  if (canCreate === false) {
    return (
      <Tooltip content="You need permission to create connectors">
        <Button variant="primary" type="button" aria-disabled>
          <Plus />
          <span>Create connector</span>
        </Button>
      </Tooltip>
    );
  }
  return (
    <Button variant="primary" type="button" onClick={onClick}>
      <Plus />
      <span>Create connector</span>
    </Button>
  );
}

/** Salesforce password sign-in is retiring: point at the connectors to move. */
function SalesforceAuthMigrationNotice() {
  const { data: hasLegacyConnector } = useHasLegacySalesforceConnector();
  if (!hasLegacyConnector) return null;
  return (
    <Notice
      tone="warning"
      action={
        <Button asChild>
          <Link href={`${CONNECTORS_HREF}?connectorType=salesforce`}>
            Review Salesforce connectors
          </Link>
        </Button>
      }
    >
      Salesforce password sign-in retires in Summer ’27. Move existing
      connectors to OAuth.
    </Notice>
  );
}

function ConnectorRow({
  connector,
  checked,
  anySelected,
  lockedReason,
  canUpdate,
  canDelete,
  onShift,
  onCheck,
  onEdit,
  onDelete,
}: {
  connector: ConnectorItem;
  checked: boolean;
  anySelected: boolean;
  /** Managed as code: it can be opened and synced, not changed. */
  lockedReason: string | undefined;
  canUpdate: boolean;
  canDelete: boolean;
  onShift: (held: boolean) => void;
  onCheck: (on: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const href = connectorHref(connector.id);
  const editReason =
    lockedReason ??
    (canUpdate ? undefined : "You need permission to change connectors");
  return (
    // The name's link covers the row, so a click anywhere opens the
    // connector; the box, labels and actions sit above it.
    <Tr selected={checked} className="relative">
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="relative z-10"
            onPointerDownCapture={(event) => onShift(event.shiftKey)}
            onKeyDownCapture={(event) => onShift(event.shiftKey)}
          >
            <TableRowSelect
              icon={
                <ConnectorTypeIcon
                  type={connector.connectorType}
                  className="size-4"
                />
              }
              label={`Select ${connector.name}`}
              checked={checked}
              anySelected={anySelected}
              onCheckedChange={onCheck}
            />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <Link
                href={href}
                title={connector.name}
                className="min-w-0 truncate font-medium text-strong underline-offset-4 after:absolute after:inset-0 hover:underline"
              >
                {connector.name}
              </Link>
              <span className="relative z-10 flex min-w-0">
                <LabelTags labels={connector.labels} />
              </span>
            </div>
            <Truncate className="text-xs text-muted-foreground">
              {connector.description ||
                (CONNECTOR_TYPE_LABELS[
                  connector.connectorType as ConnectorType
                ] ??
                  connector.connectorType)}
            </Truncate>
          </div>
        </div>
      </Td>
      <Td className={COLUMN.status}>
        {connector.lastSyncAt ? (
          <div className="flex min-w-0 flex-col items-start gap-0.5">
            <SyncStatusChip status={connector.lastSyncStatus} />
            <span className="truncate text-xs text-muted-foreground">
              {formatRelativeTimeFromNow(connector.lastSyncAt, {
                strict: true,
              })}
            </span>
          </div>
        ) : (
          <span className="text-muted-foreground">Never synced</span>
        )}
      </Td>
      <Td align="end" className={COLUMN.documents}>
        {connector.totalDocsIngested.toLocaleString()}
      </Td>
      <Td className={cn("text-muted-foreground", COLUMN.schedule)}>
        <Truncate>{formatCronSchedule(connector.schedule)}</Truncate>
      </Td>
      <Td actions className="pr-4">
        <div
          className={cn(
            "relative z-10 flex justify-end",
            TABLE_ROW_ACTION_CLASS,
          )}
        >
          {!editReason && (
            <Button
              variant="ghost"
              icon
              type="button"
              aria-label={`Edit ${connector.name}`}
              onClick={onEdit}
            >
              <Pencil />
            </Button>
          )}
          <Menu>
            <MenuTrigger asChild>
              <Button
                variant="ghost"
                icon
                type="button"
                aria-label={`More actions for ${connector.name}`}
              >
                <MoreHorizontal />
              </Button>
            </MenuTrigger>
            <MenuContent align="end" className="w-64">
              <MenuItem asChild icon={<Plug />}>
                <Link href={href}>Open</Link>
              </MenuItem>
              <MenuItem icon={<Pencil />} reason={editReason} onSelect={onEdit}>
                Edit
              </MenuItem>
              <MenuItem
                destructive
                icon={<Trash2 />}
                reason={
                  lockedReason ??
                  (canDelete
                    ? undefined
                    : "You need permission to delete connectors")
                }
                onSelect={onDelete}
              >
                Delete
              </MenuItem>
            </MenuContent>
          </Menu>
        </div>
      </Td>
    </Tr>
  );
}

/**
 * A connector in the trash. It doesn't open (its page would not find it);
 * a restored one comes back off, its credential gone, and signs in again
 * through Edit.
 */
function DeletedRow({
  connector,
  canRestore,
  adminReason,
  onRestore,
  onPurge,
}: {
  connector: ConnectorItem;
  canRestore: boolean;
  adminReason: string | undefined;
  onRestore: () => void;
  onPurge: () => void;
}) {
  return (
    <Tr>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={
              <ConnectorTypeIcon
                type={connector.connectorType}
                className="size-4"
              />
            }
            label={connector.name}
            checked={false}
            anySelected={false}
          />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <Truncate className="font-medium text-strong">
                {connector.name}
              </Truncate>
              <LabelTags labels={connector.labels} />
            </div>
            {connector.description && (
              <Truncate className="text-xs text-muted-foreground">
                {connector.description}
              </Truncate>
            )}
          </div>
        </div>
      </Td>
      <Td className={cn("text-muted-foreground", COLUMN.deleted)}>
        {formatRelativeTimeFromNow(connector.deletedAt, { strict: true })}
      </Td>
      <Td actions className="pr-4">
        <div className={cn("flex justify-end", TABLE_ROW_ACTION_CLASS)}>
          {canRestore && (
            <Button
              variant="ghost"
              icon
              type="button"
              aria-label={`Restore ${connector.name}`}
              onClick={onRestore}
            >
              <ArchiveRestore />
            </Button>
          )}
          <Menu>
            <MenuTrigger asChild>
              <Button
                variant="ghost"
                icon
                type="button"
                aria-label={`More actions for ${connector.name}`}
              >
                <MoreHorizontal />
              </Button>
            </MenuTrigger>
            <MenuContent align="end" className="w-64">
              <MenuItem
                icon={<ArchiveRestore />}
                reason={
                  canRestore
                    ? undefined
                    : "You need permission to delete connectors"
                }
                onSelect={onRestore}
              >
                Restore
              </MenuItem>
              <MenuItem
                destructive
                icon={<Trash2 />}
                reason={adminReason}
                onSelect={onPurge}
              >
                {PERMANENT_DELETE_LABEL}
              </MenuItem>
            </MenuContent>
          </Menu>
        </div>
      </Td>
    </Tr>
  );
}
