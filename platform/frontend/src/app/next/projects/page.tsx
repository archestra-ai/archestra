"use client";

import { FolderKanban, Plus, Trash2, UserPlus } from "lucide-react";
import {
  type ComponentProps,
  type ReactNode,
  useEffect,
  useMemo,
  useState,
} from "react";
import { toast } from "sonner";
import { ErrorBoundary } from "@/app/_parts/error-boundary";
import { ChatListBar, useChatList, YOURS } from "@/app/next/_parts/chat-list";
import { useRowSelection } from "@/app/next/knowledge/_parts/use-row-selection";
import { BulkResourceAccessDialog } from "@/components/bulk-resource-access-dialog";
import { Button } from "@/components/kit/button";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import { FilterBar } from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS } from "@/components/kit/page-header";
import { Pagination } from "@/components/kit/pagination";
import { SelectionAction, SelectionBar } from "@/components/kit/selection-bar";
import { Skeleton } from "@/components/kit/skeleton";
import {
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  TableSelectAll,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { useAccessFilterCategories } from "@/components/list-filters/access-filter";
import { useLabelsFilterCategory } from "@/components/list-filters/labels-filter";
import { useStatusFilterCategory } from "@/components/list-filters/status-filter";
import { NoApiKeySetup } from "@/components/no-api-key-setup";
import {
  adminGateReason,
  PERMANENT_DELETE_LABEL,
} from "@/components/permanent-delete";
import { CreateProjectDialog } from "@/components/projects/create-project-dialog";
import { EditProjectDialog } from "@/components/projects/edit-project-dialog";
import { RESOURCE_ACCESS_FILTER_PARAMS } from "@/components/resource-access-filter";
import { useScopeFilterParams } from "@/components/resource-scope-filter";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { reportBulkOutcome } from "@/lib/bulk-action";
import {
  useProjectLabelKeys,
  useProjectLabelValues,
} from "@/lib/entity-labels.query";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useDialogUrlParam } from "@/lib/hooks/use-dialog-url-param";
import {
  iacManagedLockReason,
  useIacManagedLabel,
} from "@/lib/hooks/use-iac-managed-lock";
import { useHasAnyApiKey } from "@/lib/llm-provider-api-keys.query";
import { useIsGlobalAdmin } from "@/lib/organization.query";
import { canManageProject } from "@/lib/projects/project-permissions";
import { sortProjectsPinnedFirst } from "@/lib/projects/project-sort";
import {
  useAllMatchingProjects,
  useBulkDeleteProjects,
  useDeleteProject,
  usePermanentlyDeleteProject,
  usePinProject,
  useProject,
  useProjects,
  useRestoreProject,
} from "@/lib/projects/projects.query";
import { cn } from "@/lib/utils/tailwind";
import { ProjectDeleteDialog } from "./_parts/project-delete-dialog";
import {
  COLUMN,
  DeletedProjectRow,
  type ProjectHandlers,
  type ProjectListItem,
  type ProjectReasons,
  ProjectTableRow,
} from "./_parts/project-rows";
import { ProjectTiles } from "./_parts/project-tiles";

/**
 * The reader's projects in chat, every project in All settings (`useChatList`):
 * pinned ones as tiles and the rest in a table.
 */
export default function NextProjectsPage() {
  return (
    <ErrorBoundary>
      <ProjectsList />
    </ErrorBoundary>
  );
}

/** Pinned tiles are one request; more pins than this are unusual. */
const PINNED_LIMIT = 100;

function ProjectsList() {
  const {
    searchParams,
    pageIndex,
    pageSize,
    offset,
    setFilters,
    setPagination,
  } = useDataTableQueryParams();

  const { showsAll, defaultAccess } = useChatList("projects");

  // ===== Filters, from the URL =====
  const search = searchParams.get("search") || "";
  const labels = searchParams.get("labels") || undefined;
  // The trash. The backend serves it to overseers of every project only, and
  // serves it whole: search, access and labels don't apply there.
  const deletedView = showsAll && searchParams.get("status") === "deleted";
  const { hasActiveScopeFilters, scope, access, sharedWith, owner } =
    useScopeFilterParams({ defaultAccess });
  const filters = {
    scope,
    access: showsAll ? access : YOURS,
    sharedWith: showsAll ? sharedWith : undefined,
    owner: showsAll ? owner : undefined,
    search: search || undefined,
    labels,
  };
  const filtered = Boolean(
    search || labels || (showsAll && hasActiveScopeFilters) || deletedView,
  );
  const clearFilters = () =>
    setFilters({
      search: null,
      labels: null,
      status: null,
      ...Object.fromEntries(
        RESOURCE_ACCESS_FILTER_PARAMS.map((param) => [param, null]),
      ),
    });

  // ===== Data =====
  // Pinned projects are tiles from their own request under the same
  // filters; the table pages through the rest. The trash has no tiles.
  const pinned = useProjects({
    ...filters,
    // A pin makes a project theirs, whoever it is open to.
    access: showsAll ? access : defaultAccess,
    pinned: true,
    limit: PINNED_LIMIT,
    offset: 0,
    enabled: !deletedView,
    toastOnError: false,
  });
  const list = useProjects({
    ...(deletedView ? {} : filters),
    pinned: deletedView ? undefined : false,
    status: deletedView ? "deleted" : undefined,
    limit: pageSize,
    offset,
    toastOnError: false,
  });
  const rows = list.data?.data ?? [];
  const total = list.data?.pagination.total ?? 0;
  const pinnedProjects = useMemo(
    () => (deletedView ? [] : sortProjectsPinnedFirst(pinned.data?.data ?? [])),
    [pinned.data, deletedView],
  );
  // A filter or a pin can leave the URL past the last page.
  useEffect(() => {
    if (pageIndex > 0 && list.data && offset >= list.data.pagination.total) {
      setPagination({
        pageIndex: Math.max(
          0,
          Math.ceil(list.data.pagination.total / pageSize) - 1,
        ),
        pageSize,
      });
    }
  }, [list.data, pageIndex, offset, pageSize, setPagination]);

  const apiKeys = useHasAnyApiKey();
  const noApiKey =
    !apiKeys.isLoading && !apiKeys.isLoadError && !apiKeys.hasAnyApiKey;
  // Like /chat: the add-key prompt stands alone, without the version footer.
  useEffect(() => {
    if (!noApiKey) return;
    document.body.classList.add("hide-version");
    return () => document.body.classList.remove("hide-version");
  }, [noApiKey]);

  // ===== Who may do what =====
  const { data: canCreate } = useHasPermissions({ project: ["create"] });
  const { data: canUpdate } = useHasPermissions({ project: ["update"] });
  const { data: canDelete } = useHasPermissions({ project: ["delete"] });
  const { data: isProjectAdmin } = useHasPermissions(
    { project: ["update"] },
    "*",
  );
  const admin = useIsGlobalAdmin();
  const iacManagedLabel = useIacManagedLabel();
  const reasonsFor = (project: ProjectListItem): ProjectReasons => ({
    change:
      iacManagedLockReason(project.labels, iacManagedLabel) ??
      (canManageProject(project.viewerRole, !!isProjectAdmin)
        ? undefined
        : "Only its owner or a project admin can change it"),
  });
  const canShareItem = (project: ProjectListItem) =>
    !!canUpdate && canManageProject(project.viewerRole, !!isProjectAdmin);
  const canDeleteItem = (project: ProjectListItem) =>
    !!canDelete && canManageProject(project.viewerRole, !!isProjectAdmin);
  const canSelect = (project: ProjectListItem) =>
    !deletedView && (canShareItem(project) || canDeleteItem(project));

  // ===== Dialogs and actions =====
  const [creating, setCreating] = useState(false);
  const editId = searchParams.get("edit");
  const { data: editingFromUrl } = useProject(editId ?? undefined);
  const editDialog = useDialogUrlParam<{ id: string }>({
    paramName: "edit",
    entityFromUrl: editingFromUrl ?? null,
  });
  const [deleting, setDeleting] = useState<ProjectListItem | null>(null);
  const [purging, setPurging] = useState<ProjectListItem | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [bulkSharing, setBulkSharing] = useState(false);
  const pin = usePinProject();
  const deleteProject = useDeleteProject();
  const restore = useRestoreProject();
  const purge = usePermanentlyDeleteProject();
  const bulkDelete = useBulkDeleteProjects();
  const handlers: ProjectHandlers = {
    onTogglePin: (project) =>
      pin.mutate({ id: project.id, pinned: !project.pinnedAt }),
    onEdit: (project) => editDialog.open(project),
    onDelete: setDeleting,
  };

  // ===== Selection =====
  const selectableRows = rows.filter(canSelect);
  const selection = useRowSelection({
    ids: selectableRows.map((project) => project.id),
    signature: JSON.stringify(filters),
  });
  const allMatching = useAllMatchingProjects(
    { ...filters, pinned: false },
    { enabled: selection.allMatching },
  );
  useEffect(() => {
    if (selection.allMatching && allMatching.isError) {
      toast.error("Couldn't select all matching projects", {
        id: "next-projects-all-matching-error",
      });
    }
  }, [selection.allMatching, allMatching.isError]);
  const selected =
    selection.allMatching && allMatching.data
      ? allMatching.data.filter(canSelect)
      : selectableRows.filter((project) => selection.isChecked(project.id));
  const selectedForSharing = selected.filter(canShareItem);
  const selectedForDelete = selected.filter(canDeleteItem);
  const selectionBusy = selection.allMatching && allMatching.isFetching;

  // ===== Filter categories =====
  const accessCategories = useAccessFilterCategories({
    resource: "project",
    defaultAccess,
    visible: showsAll && !deletedView,
    onChange: (updates) => setFilters(updates),
  });
  const labelsCategory = {
    ...useLabelsFilterCategory({
      labelsParam: labels,
      useLabelKeys: useProjectLabelKeys,
      useLabelValues: useProjectLabelValues,
      onChange: (next) => setFilters({ labels: next }),
    }),
    visible: !deletedView,
  };
  const deletedCategory = useStatusFilterCategory({
    value: deletedView ? "deleted" : "active",
    deletePermission: { project: ["update"] },
    deletePermissionScope: "*",
    onChange: (next) => {
      selection.clear();
      setFilters({ status: next === "deleted" ? "deleted" : null });
    },
  });
  const statusCategory = {
    ...deletedCategory,
    visible: showsAll && deletedCategory.visible,
  };

  // ===== Render =====
  const createButton = apiKeys.hasAnyApiKey && (
    <CreateButton canCreate={canCreate} onClick={() => setCreating(true)} />
  );
  const pageBar = (
    <ChatListBar
      list="projects"
      showsAll={showsAll}
      primaryAction={!noApiKey && createButton}
    />
  );

  // A failed keys request is not "no keys": offer a retry, not the setup.
  if (!apiKeys.isLoading && apiKeys.isLoadError) {
    return (
      <Shell bar={pageBar}>
        <LoadError
          title="Couldn't load your LLM providers"
          onRetry={() => void apiKeys.refetch()}
        />
      </Shell>
    );
  }
  // With no LLM key there is nothing to run a project on: add one first.
  if (noApiKey) {
    return (
      <Shell bar={pageBar}>
        <NoApiKeySetup description="Connect an LLM provider to start a project" />
      </Shell>
    );
  }

  const loadError =
    list.isLoadingError || (!deletedView && pinned.isLoadingError);
  const loading =
    (list.isPending || (!deletedView && pinned.isPending)) && rows.length === 0;
  const nothingAtAll =
    !loading &&
    !filtered &&
    pageIndex === 0 &&
    rows.length === 0 &&
    pinnedProjects.length === 0;
  // Every project is a tile: the table has nothing left to show.
  const tableShown =
    loading ||
    deletedView ||
    rows.length > 0 ||
    pageIndex > 0 ||
    pinnedProjects.length === 0;
  const pageFullySelected =
    selectableRows.length > 0 && selection.pageFullySelected;

  return (
    <Shell bar={pageBar}>
      {loadError ? (
        <LoadError
          title="Couldn't load your projects"
          error={list.error ?? pinned.error}
          onRetry={() => {
            void list.refetch();
            if (!deletedView) void pinned.refetch();
          }}
        />
      ) : nothingAtAll ? (
        <EmptyCard
          icon={FolderKanban}
          title="No projects yet"
          description="A project keeps related chats and their files together. Share it to let teammates follow along and start their own chats."
          action={
            canCreate && (
              <Button
                type="button"
                variant="primary"
                onClick={() => setCreating(true)}
              >
                <Plus />
                <span>New project</span>
              </Button>
            )
          }
        />
      ) : (
        <>
          <FilterBar
            search={
              deletedView
                ? undefined
                : {
                    value: search,
                    onChange: (value) => setFilters({ search: value || null }),
                    placeholder: "Search projects",
                    loading: list.isFetching || pinned.isFetching,
                  }
            }
            categories={[...accessCategories, labelsCategory, statusCategory]}
            trailing={
              <SelectionBar
                count={selected.length}
                onClear={selection.clear}
                selectAllMatching={{
                  total:
                    selection.allMatching && allMatching.data
                      ? selected.length
                      : total,
                  active: selection.allMatching,
                  pageFullySelected,
                  onSelectAll: selection.selectAllMatching,
                }}
              >
                {canUpdate && (
                  <GatedSelectionAction
                    reason={
                      selectedForSharing.length === 0
                        ? "You can't share any of the selected projects"
                        : undefined
                    }
                    disabled={selectionBusy}
                    onClick={() => setBulkSharing(true)}
                  >
                    <UserPlus />
                    <span>Add access</span>
                  </GatedSelectionAction>
                )}
                {canDelete && (
                  <GatedSelectionAction
                    destructive
                    reason={
                      selectedForDelete.length === 0
                        ? "You can't delete any of the selected projects"
                        : undefined
                    }
                    disabled={bulkDelete.isPending || selectionBusy}
                    onClick={() => setBulkDeleting(true)}
                  >
                    <Trash2 />
                    <span>Delete</span>
                  </GatedSelectionAction>
                )}
              </SelectionBar>
            }
          />

          {!deletedView && (
            <ProjectTiles
              projects={pinnedProjects}
              isLoading={pinned.isPending}
              reasonsFor={reasonsFor}
              handlers={handlers}
            />
          )}

          {tableShown && (
            <section
              aria-label={
                deletedView
                  ? "Deleted projects"
                  : showsAll
                    ? "All projects"
                    : "Your projects"
              }
            >
              <TableCard>
                {(loading || rows.length > 0) && (
                  <Table>
                    <TableHeader>
                      <Th
                        leading={
                          !deletedView && (
                            <TableSelectAll
                              label="Select all projects on this page"
                              checked={
                                pageFullySelected
                                  ? true
                                  : selection.pageSomeSelected
                                    ? "indeterminate"
                                    : false
                              }
                              anySelected={selection.anySelected}
                              onCheckedChange={selection.checkPage}
                            />
                          )
                        }
                      >
                        Name
                      </Th>
                      {deletedView ? (
                        <Th className={COLUMN.deleted}>Deleted</Th>
                      ) : (
                        <>
                          <Th className={COLUMN.chats}>Chats</Th>
                          <Th className={COLUMN.created}>Created</Th>
                        </>
                      )}
                      <Th className="w-[96px] pr-4">
                        <span className="sr-only">Actions</span>
                      </Th>
                    </TableHeader>
                    <TableBody>
                      {loading
                        ? [0, 1, 2].map((index) => (
                            <Tr key={index}>
                              <Td colSpan={4}>
                                <Skeleton className="h-5 w-1/2" />
                              </Td>
                            </Tr>
                          ))
                        : rows.map((project) =>
                            deletedView ? (
                              <DeletedProjectRow
                                key={project.id}
                                project={project}
                                restoreReason={
                                  canDelete
                                    ? undefined
                                    : "You need permission to delete projects"
                                }
                                permanentDeleteReason={adminGateReason(admin)}
                                onRestore={() =>
                                  restore.mutate({ id: project.id })
                                }
                                onPermanentlyDelete={() => setPurging(project)}
                              />
                            ) : (
                              <ProjectTableRow
                                key={project.id}
                                project={project}
                                reasons={reasonsFor(project)}
                                handlers={handlers}
                                checked={
                                  canSelect(project) &&
                                  selection.isChecked(project.id)
                                }
                                anySelected={selection.anySelected}
                                selectable={canSelect(project)}
                                onShift={selection.setShift}
                                onCheck={(on) =>
                                  selection.check(project.id, on)
                                }
                              />
                            ),
                          )}
                    </TableBody>
                  </Table>
                )}
                {!loading && rows.length === 0 && (
                  <TableEmpty
                    title={
                      deletedView
                        ? "No deleted projects"
                        : "No projects match your filters"
                    }
                    description={
                      deletedView ? undefined : "Try another search or filter."
                    }
                    action={
                      <Button type="button" onClick={clearFilters}>
                        {deletedView ? "Show active projects" : "Clear filters"}
                      </Button>
                    }
                  />
                )}
                <Pagination
                  total={total}
                  pageIndex={pageIndex}
                  pageSize={pageSize}
                  onChange={setPagination}
                  noun="projects"
                />
              </TableCard>
            </section>
          )}
        </>
      )}

      <CreateProjectDialog open={creating} onOpenChange={setCreating} />
      {editDialog.entity && (
        <EditProjectDialog
          projectId={editDialog.entity.id}
          open
          onOpenChange={(open) => !open && editDialog.close()}
        />
      )}
      {deleting && (
        <ProjectDeleteDialog
          project={deleting}
          onOpenChange={(open) => !open && setDeleting(null)}
          isPending={deleteProject.isPending}
          onConfirm={async () => {
            const ok = await deleteProject.mutateAsync({ id: deleting.id });
            if (ok) setDeleting(null);
          }}
        />
      )}
      <ConfirmDialog
        open={purging !== null}
        onOpenChange={(open) => !open && setPurging(null)}
        title={`Delete ${purging?.name ?? "project"} permanently?`}
        description="Its files and scheduled tasks go with it. Its chats were kept as ordinary conversations when it was deleted and stay. Nothing recovers the project itself."
        confirmLabel={PERMANENT_DELETE_LABEL}
        pendingLabel="Deleting…"
        isPending={purge.isPending}
        onConfirm={async () => {
          if (!purging) return;
          const ok = await purge.mutateAsync({ id: purging.id });
          if (ok) setPurging(null);
        }}
      />
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selectedForDelete.length} ${
          selectedForDelete.length === 1 ? "project" : "projects"
        }?`}
        description="Their chats are kept as ordinary conversations. Their files are deleted with them."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        isPending={bulkDelete.isPending}
        onConfirm={() =>
          bulkDelete.mutate(
            selectedForDelete.map(({ id, name }) => ({ id, name })),
            {
              onSuccess: (outcome) => {
                reportBulkOutcome({
                  outcome,
                  verb: "Deleted",
                  failureVerb: "delete",
                  noun: "project",
                });
                setBulkDeleting(false);
                // Rows that failed stay selected, to try again.
                if (outcome.failed.length === 0) selection.clear();
              },
            },
          )
        }
      />
      {bulkSharing && (
        <BulkResourceAccessDialog
          resource="project"
          items={selectedForSharing}
          open
          onOpenChange={setBulkSharing}
          onApplied={selection.clear}
        />
      )}
    </Shell>
  );
}

/** The page bar over the centred column. */
function Shell({ bar, children }: { bar: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {bar}
      <div
        className={cn(
          PAGE_COLUMN_CLASS,
          "flex min-h-0 flex-1 flex-col gap-8 pt-8",
        )}
      >
        {children}
      </div>
    </div>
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
      <Tooltip content="You need permission to create projects">
        <Button variant="primary" type="button" aria-disabled>
          <Plus />
          <span>New project</span>
        </Button>
      </Tooltip>
    );
  }
  return (
    <Button variant="primary" type="button" onClick={onClick}>
      <Plus />
      <span>New project</span>
    </Button>
  );
}

/** A bulk action that says why it can't run on this selection. */
function GatedSelectionAction({
  reason,
  onClick,
  ...props
}: ComponentProps<typeof SelectionAction> & {
  reason: string | undefined;
}) {
  if (!reason) return <SelectionAction onClick={onClick} {...props} />;
  return (
    <Tooltip content={reason}>
      <SelectionAction {...props} disabled={undefined} aria-disabled />
    </Tooltip>
  );
}
