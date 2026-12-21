"use client";

import type { archestraApiTypes } from "@archestra/shared";
import {
  ArchiveRestore,
  Database,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { CreateKnowledgeBaseDialog } from "@/app/knowledge/knowledge-bases/_parts/create-knowledge-base-dialog";
import { EditConnectorDialog } from "@/app/knowledge/knowledge-bases/_parts/edit-connector-dialog";
import { EditKnowledgeBaseDialog } from "@/app/knowledge/knowledge-bases/_parts/edit-knowledge-base-dialog";
import { useChatWithKnowledgeBase } from "@/app/knowledge/knowledge-bases/_parts/use-chat-with-knowledge-base";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { Button } from "@/components/kit/button";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import { FilterBar } from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import { Pagination } from "@/components/kit/pagination";
import { SelectionAction, SelectionBar } from "@/components/kit/selection-bar";
import { SetupSteps, setupOpen } from "@/components/kit/setup-steps";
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
import {
  useKnowledgeBaseLabelKeys,
  useKnowledgeBaseLabelValues,
} from "@/lib/entity-labels.query";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useDialogUrlParam } from "@/lib/hooks/use-dialog-url-param";
import {
  iacManagedLockReason,
  useIacManagedLabel,
} from "@/lib/hooks/use-iac-managed-lock";
import {
  useConnector,
  useConnectorsByIds,
  useUnassignConnectorFromKnowledgeBase,
} from "@/lib/knowledge/connector.query";
import {
  useAllMatchingKnowledgeBases,
  useBulkDeleteKnowledgeBases,
  useDeleteKnowledgeBase,
  useKnowledgeBase,
  useKnowledgeBasesPaginated,
  usePermanentlyDeleteKnowledgeBase,
  useRestoreKnowledgeBase,
} from "@/lib/knowledge/knowledge-base.query";
import { useIsGlobalAdmin } from "@/lib/organization.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import {
  KnowledgePage,
  useKnowledgeConfigured,
} from "../_parts/knowledge-page";
import { useRowSelection } from "../_parts/use-row-selection";
import { AddConnectorDialog } from "./_parts/add-connector-dialog";
import { KnowledgeBaseConnectorChip } from "./_parts/connector-chip";
import { useKnowledgeSetupSteps } from "./_parts/setup-steps";

type KnowledgeBaseItem =
  archestraApiTypes.GetKnowledgeBasesResponses["200"]["data"][number];
type ConnectorItem =
  archestraApiTypes.GetConnectorsResponses["200"]["data"][number];

/**
 * Columns leave as the card narrows, least useful first, so the name keeps
 * 240px: agents, then documents, then the connectors.
 */
const COLUMN = {
  connectors: "w-[208px] hidden @[34rem]:table-cell",
  documents: "w-[104px] hidden @2xl:table-cell",
  agents: "w-[80px] hidden @[46rem]:table-cell",
  deleted: "w-[144px] hidden @[28rem]:table-cell",
};

/** How many connectors a row names before the rest collapse into "+N". */
const VISIBLE_CONNECTORS = 2;

/** /next: Knowledge's Overview, the knowledge bases. */
export default function NextKnowledgeBasesPage() {
  const {
    searchParams,
    pageIndex,
    pageSize,
    offset,
    setFilters,
    setPagination,
  } = useDataTableQueryParams();
  const search = searchParams.get("search") || "";
  // The trash; the backend serves it to whoever may delete knowledge.
  const deletedView = searchParams.get("status") === "deleted";
  const labels = searchParams.get("labels") || undefined;
  const { hasActiveScopeFilters, ...scopeFilters } = useScopeFilterParams();
  const listParams = {
    search: search || undefined,
    status: deletedView ? ("deleted" as const) : undefined,
    labels,
    ...scopeFilters,
  };
  const query = useKnowledgeBasesPaginated({
    limit: pageSize,
    offset,
    ...listParams,
  });
  const rows = query.data?.data ?? [];
  const total = query.data?.pagination?.total ?? 0;
  const filtered = Boolean(
    search || deletedView || labels || hasActiveScopeFilters,
  );
  const clearFilters = () =>
    setFilters({
      search: null,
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
  const { startChat, isCreating: chatStarting } = useChatWithKnowledgeBase();

  // Sync state for exactly the connectors on this page; polls while one syncs.
  const pageConnectorIds = rows.flatMap((kb) => kb.connectors.map((c) => c.id));
  const { data: pageConnectors } = useConnectorsByIds(pageConnectorIds, {
    enabled: !deletedView,
    pollWhileSyncing: true,
  });
  const connectorsById = new Map(
    (pageConnectors ?? []).map((connector) => [connector.id, connector]),
  );

  // ===== Dialogs =====
  const [creating, setCreating] = useState(false);
  const editId = searchParams.get("edit");
  const { data: editingFromUrl } = useKnowledgeBase(editId ?? undefined);
  const editDialog = useDialogUrlParam<
    KnowledgeBaseItem | archestraApiTypes.GetKnowledgeBaseResponses["200"]
  >({ paramName: "edit", entityFromUrl: editingFromUrl ?? null });
  const connectorId = searchParams.get("connector");
  const { data: connectorFromUrl } = useConnector(connectorId ?? undefined);
  const connectorDialog = useDialogUrlParam<
    ConnectorItem | archestraApiTypes.GetConnectorResponses["200"]
  >({ paramName: "connector", entityFromUrl: connectorFromUrl ?? null });
  const [addingTo, setAddingTo] = useState<string | null>(null);
  const [removing, setRemoving] = useState<{
    connectorId: string;
    knowledgeBaseId: string;
  } | null>(null);
  const [deleting, setDeleting] = useState<KnowledgeBaseItem | null>(null);
  const [purging, setPurging] = useState<KnowledgeBaseItem | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const deleteKnowledgeBase = useDeleteKnowledgeBase();
  const restore = useRestoreKnowledgeBase();
  const purge = usePermanentlyDeleteKnowledgeBase();
  const unassign = useUnassignConnectorFromKnowledgeBase();
  const bulkDelete = useBulkDeleteKnowledgeBases();

  // ===== Selection (live knowledge bases only) =====
  const signature = JSON.stringify(listParams);
  const selection = useRowSelection({
    ids: deletedView ? [] : rows.map((kb) => kb.id),
    signature,
  });
  const allMatching = useAllMatchingKnowledgeBases(listParams, {
    enabled: selection.allMatching,
  });
  const selected: KnowledgeBaseItem[] = selection.allMatching
    ? (allMatching.data ?? [])
    : rows.filter((kb) => selection.isChecked(kb.id));

  // ===== Filters =====
  const accessCategories = useAccessFilterCategories({
    resource: "knowledgeBase",
    visible: !deletedView,
    onChange: (updates) => setFilters(updates),
  });
  const statusCategory = useStatusFilterCategory({
    value: deletedView ? "deleted" : "active",
    deletePermission: { knowledgeSource: ["delete"] },
    onChange: (value) =>
      setFilters({ status: value === "deleted" ? "deleted" : null }),
  });
  const labelsCategory = useLabelsFilterCategory({
    labelsParam: labels,
    useLabelKeys: useKnowledgeBaseLabelKeys,
    useLabelValues: useKnowledgeBaseLabelValues,
    onChange: (next) => setFilters({ labels: next }),
  });

  const setupSteps = useKnowledgeSetupSteps({
    onCreateKnowledgeBase: () => setCreating(true),
    onAddConnector: setAddingTo,
  });
  const nothingYet =
    query.isSuccess && rows.length === 0 && !filtered && total === 0;
  const showSetup = !!setupSteps && setupOpen(setupSteps);

  const lockedReason = (kb: KnowledgeBaseItem) =>
    iacManagedLockReason(kb.labels, iacManagedLabel);

  return (
    <KnowledgePage
      tab="overview"
      actions={
        <>
          <ResourceListActions resource="knowledgeBase" />
          {ready && configured && (
            <CreateButton
              canCreate={canCreate}
              variant={showSetup ? "secondary" : "primary"}
              onClick={() => setCreating(true)}
            />
          )}
        </>
      }
    >
      {setupSteps && <SetupSteps steps={setupSteps} />}

      {query.isLoadingError ? (
        <LoadError
          title="Couldn't load your knowledge bases"
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : nothingYet ? (
        // The setup steps already say what to do first.
        !showSetup && (
          <EmptyCard
            icon={Database}
            title="No knowledge bases yet"
            description={
              canCreate
                ? "A knowledge base groups the content your agents answer from: synced sources and uploaded files."
                : "Knowledge bases appear here once someone shares one with you."
            }
            action={
              canCreate && configured ? (
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => setCreating(true)}
                >
                  <Plus />
                  <span>Create knowledge base</span>
                </Button>
              ) : undefined
            }
          />
        )
      ) : (
        query.isSuccess && (
          <section aria-label="Knowledge bases" className="flex flex-col gap-3">
            <FilterBar
              search={{
                value: search,
                onChange: (value) => setFilters({ search: value || null }),
                placeholder: "Search knowledge bases",
                loading: query.isFetching,
              }}
              categories={[...accessCategories, statusCategory, labelsCategory]}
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
                            label="Select all knowledge bases on this page"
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
                        <Th className={COLUMN.connectors}>Connectors</Th>
                        <Th align="end" className={COLUMN.documents}>
                          Documents
                        </Th>
                        <Th align="end" className={COLUMN.agents}>
                          Agents
                        </Th>
                      </>
                    )}
                    <Th className="w-[96px] pr-4">
                      <span className="sr-only">Actions</span>
                    </Th>
                  </TableHeader>
                  <TableBody>
                    {rows.map((kb) =>
                      deletedView ? (
                        <DeletedRow
                          key={kb.id}
                          knowledgeBase={kb}
                          canRestore={canDelete === true}
                          adminReason={adminGateReason(admin)}
                          onRestore={() => restore.mutate(kb.id)}
                          onPurge={() => setPurging(kb)}
                        />
                      ) : (
                        <KnowledgeBaseRow
                          key={kb.id}
                          knowledgeBase={kb}
                          connectorsById={connectorsById}
                          checked={selection.isChecked(kb.id)}
                          anySelected={selection.anySelected}
                          lockedReason={lockedReason(kb)}
                          canUpdate={canUpdate === true}
                          canDelete={canDelete === true}
                          chatStarting={chatStarting}
                          onShift={selection.setShift}
                          onCheck={(on) => selection.check(kb.id, on)}
                          onChat={() => void startChat(kb)}
                          onAddConnector={() => setAddingTo(kb.id)}
                          onEdit={() => editDialog.open(kb)}
                          onDelete={() => setDeleting(kb)}
                          onEditConnector={(connector) =>
                            connectorDialog.open(connector)
                          }
                          onRemoveConnector={(id) =>
                            setRemoving({
                              connectorId: id,
                              knowledgeBaseId: kb.id,
                            })
                          }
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
                      ? "No deleted knowledge bases"
                      : "No knowledge bases match your filters"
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
                noun="knowledge bases"
              />
            </TableCard>
          </section>
        )
      )}

      <CreateKnowledgeBaseDialog open={creating} onOpenChange={setCreating} />
      {editDialog.entity && (
        <EditKnowledgeBaseDialog
          knowledgeBase={editDialog.entity}
          open
          onOpenChange={(open) => !open && editDialog.close()}
        />
      )}
      {connectorDialog.entity && (
        <EditConnectorDialog
          connector={connectorDialog.entity}
          open
          onOpenChange={(open) => !open && connectorDialog.close()}
        />
      )}
      {addingTo && (
        <AddConnectorDialog
          knowledgeBaseId={addingTo}
          assignedConnectorIds={
            new Set(
              rows
                .find((kb) => kb.id === addingTo)
                ?.connectors.map((c) => c.id) ?? [],
            )
          }
          open
          onOpenChange={(open) => !open && setAddingTo(null)}
        />
      )}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title="Remove the connector from this knowledge base?"
        description="The connector keeps working and can be added again later."
        confirmLabel="Remove"
        pendingLabel="Removing…"
        isPending={unassign.isPending}
        onConfirm={async () => {
          if (!removing) return;
          const result = await unassign.mutateAsync(removing);
          if (result) setRemoving(null);
        }}
      />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete ${deleting?.name ?? "knowledge base"}?`}
        description="Its connectors keep working. An admin can restore it from Deleted until it is permanently removed."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        isPending={deleteKnowledgeBase.isPending}
        onConfirm={async () => {
          if (!deleting) return;
          const result = await deleteKnowledgeBase.mutateAsync(deleting.id);
          if (result) setDeleting(null);
        }}
      />
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selected.length} ${selected.length === 1 ? "knowledge base" : "knowledge bases"}?`}
        description="Their connectors keep working; agents using them lose that knowledge until it is reassigned."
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
                noun: "knowledge base",
                plural: "knowledge bases",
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
        title={`Delete ${purging?.name ?? "knowledge base"} permanently?`}
        description="It goes with its agent and connector assignments, and nothing recovers it. Its connectors keep working."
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
  variant,
  onClick,
}: {
  canCreate: boolean | undefined;
  variant: "primary" | "secondary";
  onClick: () => void;
}) {
  if (canCreate === false) {
    return (
      <Tooltip content="You need permission to create knowledge bases">
        <Button variant={variant} type="button" aria-disabled>
          <Plus />
          <span>Create knowledge base</span>
        </Button>
      </Tooltip>
    );
  }
  return (
    <Button variant={variant} type="button" onClick={onClick}>
      <Plus />
      <span>Create knowledge base</span>
    </Button>
  );
}

function KnowledgeBaseRow({
  knowledgeBase: kb,
  connectorsById,
  checked,
  anySelected,
  lockedReason,
  canUpdate,
  canDelete,
  chatStarting,
  onShift,
  onCheck,
  onChat,
  onAddConnector,
  onEdit,
  onDelete,
  onEditConnector,
  onRemoveConnector,
}: {
  knowledgeBase: KnowledgeBaseItem;
  connectorsById: Map<string, ConnectorItem>;
  checked: boolean;
  anySelected: boolean;
  /** Managed as code: chatting stays open, changing it does not. */
  lockedReason: string | undefined;
  canUpdate: boolean;
  canDelete: boolean;
  chatStarting: boolean;
  onShift: (held: boolean) => void;
  onCheck: (on: boolean) => void;
  onChat: () => void;
  onAddConnector: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onEditConnector: (connector: ConnectorItem) => void;
  onRemoveConnector: (connectorId: string) => void;
}) {
  const hasDocs = kb.totalDocsIndexed > 0;
  const changeReason =
    lockedReason ??
    (canUpdate ? undefined : "You need permission to change knowledge bases");
  const chatReason = !hasDocs
    ? "Add a connector and index documents first"
    : chatStarting
      ? "Starting a chat…"
      : undefined;
  const visible = kb.connectors.slice(0, VISIBLE_CONNECTORS);
  const hidden = kb.connectors.slice(VISIBLE_CONNECTORS);
  return (
    <Tr selected={checked}>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <span
            onPointerDownCapture={(event) => onShift(event.shiftKey)}
            onKeyDownCapture={(event) => onShift(event.shiftKey)}
          >
            <TableRowSelect
              icon={<Database aria-hidden />}
              label={`Select ${kb.name}`}
              checked={checked}
              anySelected={anySelected}
              onCheckedChange={onCheck}
            />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <Truncate className="font-medium text-strong">{kb.name}</Truncate>
              <LabelTags labels={kb.labels} />
            </div>
            {kb.description && (
              <Truncate className="text-xs text-muted-foreground">
                {kb.description}
              </Truncate>
            )}
          </div>
        </div>
      </Td>
      <Td className={COLUMN.connectors}>
        {kb.connectors.length === 0 ? (
          changeReason ? (
            <span className="text-muted-foreground">None</span>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-ml-2 font-normal text-muted-foreground"
              onClick={onAddConnector}
            >
              <Plus />
              <span>Add connector</span>
            </Button>
          )
        ) : (
          <div className="flex min-w-0 items-center gap-1">
            {visible.map((connector) => (
              <KnowledgeBaseConnectorChip
                key={connector.id}
                connector={connector}
                detail={connectorsById.get(connector.id)}
                lockedReason={changeReason}
                onEdit={onEditConnector}
                onRemove={() => onRemoveConnector(connector.id)}
              />
            ))}
            {hidden.length > 0 && (
              <Tooltip content={hidden.map((c) => c.name).join(", ")}>
                <span
                  // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- focus shows the names the count stands for
                  tabIndex={0}
                  className="shrink-0 text-xs text-muted-foreground"
                >
                  +{hidden.length}
                </span>
              </Tooltip>
            )}
          </div>
        )}
      </Td>
      <Td align="end" className={COLUMN.documents}>
        {kb.totalDocsIndexed.toLocaleString()}
      </Td>
      <Td align="end" className={COLUMN.agents}>
        {kb.assignedAgentCount}
      </Td>
      <Td actions className="pr-4">
        <div className={cn("flex justify-end", TABLE_ROW_ACTION_CLASS)}>
          {hasDocs && (
            <Button
              variant="ghost"
              icon
              type="button"
              aria-label={`Chat with ${kb.name}`}
              disabled={chatStarting}
              onClick={onChat}
            >
              <MessageSquare />
            </Button>
          )}
          <Menu>
            <MenuTrigger asChild>
              <Button
                variant="ghost"
                icon
                type="button"
                aria-label={`More actions for ${kb.name}`}
              >
                <MoreHorizontal />
              </Button>
            </MenuTrigger>
            <MenuContent align="end" className="w-64">
              <MenuItem
                icon={<MessageSquare />}
                reason={chatReason}
                onSelect={onChat}
              >
                Chat with it
              </MenuItem>
              <MenuItem
                icon={<Plus />}
                reason={changeReason}
                onSelect={onAddConnector}
              >
                Add connector
              </MenuItem>
              <MenuItem
                icon={<Pencil />}
                reason={changeReason}
                onSelect={onEdit}
              >
                Edit
              </MenuItem>
              <MenuItem
                destructive
                icon={<Trash2 />}
                reason={
                  lockedReason ??
                  (canDelete
                    ? undefined
                    : "You need permission to delete knowledge bases")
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

function DeletedRow({
  knowledgeBase: kb,
  canRestore,
  adminReason,
  onRestore,
  onPurge,
}: {
  knowledgeBase: KnowledgeBaseItem;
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
            icon={<Database aria-hidden />}
            label={kb.name}
            checked={false}
            anySelected={false}
          />
          <div className="min-w-0 flex-1">
            <Truncate className="font-medium text-strong">{kb.name}</Truncate>
            {kb.description && (
              <Truncate className="text-xs text-muted-foreground">
                {kb.description}
              </Truncate>
            )}
          </div>
        </div>
      </Td>
      <Td className={cn("text-muted-foreground", COLUMN.deleted)}>
        {formatRelativeTimeFromNow(kb.deletedAt, { strict: true })}
      </Td>
      <Td actions className="pr-4">
        <div className={cn("flex justify-end", TABLE_ROW_ACTION_CLASS)}>
          {canRestore && (
            <Button
              variant="ghost"
              icon
              type="button"
              aria-label={`Restore ${kb.name}`}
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
                aria-label={`More actions for ${kb.name}`}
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
                    : "You need permission to delete knowledge bases"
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
