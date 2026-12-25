"use client";

import type { ColumnDef, RowSelectionState } from "@tanstack/react-table";
import {
  ChevronLeft,
  Files,
  FileText,
  Folder,
  FolderPlus,
  Pencil,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { KnowledgePageLayout } from "@/app/knowledge/_parts/knowledge-page-layout";
import { AddToKnowledgeBaseDialog } from "@/app/knowledge/files/_parts/add-to-knowledge-base-dialog";
import { DirectoryDialog } from "@/app/knowledge/files/_parts/directory-dialog";
import { EditFileDialog } from "@/app/knowledge/files/_parts/edit-file-dialog";
import { UploadFileDialog } from "@/app/knowledge/files/_parts/upload-file-dialog";
import { BulkResourceAccessDialog } from "@/components/bulk-resource-access-dialog";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { EntityLabelFilter } from "@/components/entity-label-filter";
import {
  FilePreviewDialog,
  type PreviewableDocument,
} from "@/components/files/file-preview-dialog";
import {
  CollectionFilters,
  FilterBar,
  filterControlClass,
  filterSearchClass,
} from "@/components/filter-bar";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { LabelTags } from "@/components/label-tags";
import { QueryLoadError } from "@/components/query-load-error";
import {
  RESOURCE_ACCESS_FILTER_PARAMS,
  ResourceAccessFilter,
} from "@/components/resource-access-filter";
import { useScopeFilterParams } from "@/components/resource-scope-filter";
import { SearchInput } from "@/components/search-input";
import { TableRowActions } from "@/components/table-row-actions";
import { BulkActions } from "@/components/ui/bulk-actions-bar";
import { BulkActionsScope } from "@/components/ui/bulk-actions-context";
import { createSelectColumn } from "@/components/ui/bulk-select-column";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { PermissionButton } from "@/components/ui/permission-button";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { reportBulkOutcome } from "@/lib/bulk-action";
import {
  useKnowledgeFileLabelKeys,
  useKnowledgeFileLabelValues,
} from "@/lib/entity-labels.query";
import { useControlledRowSelection } from "@/lib/hooks/use-bulk-selection";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import {
  iacManagedLockReason,
  useIacManagedLabel,
} from "@/lib/hooks/use-iac-managed-lock";
import { useQueryParamsAdapter } from "@/lib/hooks/use-query-params-adapter";
import {
  type KnowledgeDirectory,
  type KnowledgeFile,
  type KnowledgeSelectionItem,
  ROOT_DIRECTORY,
  useAllMatchingKnowledgeFiles,
  useBulkDeleteKnowledgeItems,
  useDeleteKnowledgeDirectory,
  useDeleteKnowledgeFile,
  useKnowledgeDirectories,
  useKnowledgeFiles,
  useKnowledgePermissionSelection,
} from "@/lib/knowledge/knowledge-file.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";

/**
 * Directories and files share one table rather than sitting either side of a
 * split. A left rail cost ~220px of the only area that needed width, which
 * squeezed the columns until their headers wrapped one letter per line — and it
 * gave directories a second, inconsistent selection model. As rows they get the
 * same checkboxes, the same bulk actions, and the table gets the full width.
 */
type Row =
  | { kind: "directory"; id: string; directory: KnowledgeDirectory }
  | { kind: "file"; id: string; file: KnowledgeFile };

/** Who added this row, whichever half of the mixed listing it came from. */
function _rowCreatedBy(row: Row) {
  return row.kind === "directory"
    ? row.directory.createdBy
    : row.file.createdBy;
}

/**
 * The repository's three audiences map onto the app-wide scope vocabulary, so a
 * document's visibility reads exactly like an agent's or a project's instead of
 * inventing a second badge style for the same idea.
 */

export default function KnowledgeFilesPage() {
  const queryParamsAdapter = useQueryParamsAdapter();
  const iacManagedLabel = useIacManagedLabel();
  const replaceLocation = queryParamsAdapter.updateQueryParams;
  const {
    pageIndex,
    pageSize,
    offset,
    setPagination,
    searchParams,
    updateQueryParams,
  } = useDataTableQueryParams({ queryParamsAdapter });
  // Label filtering is server-side, so the value rides the list query.
  const labelsFilter = searchParams.get("labels") || undefined;
  // The access filters narrow documents; directories arrive whole.
  const { hasActiveScopeFilters, access, sharedWith, owner } =
    useScopeFilterParams();

  const requestedDirectoryId = searchParams.get("directoryId");
  const [search, setSearch] = useState("");
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const [uploadOpen, setUploadOpen] = useState(false);
  const [addToKbOpen, setAddToKbOpen] = useState(false);
  const [directoryDialog, setDirectoryDialog] = useState<{
    open: boolean;
    directory?: KnowledgeDirectory;
  }>({ open: false });
  const [editFile, setEditFile] = useState<KnowledgeFile>();
  const [previewFile, setPreviewFile] = useState<PreviewableDocument>();

  const {
    data: directories = [],
    isSuccess: hasDirectoryList,
    isFetching: isFetchingDirectories,
  } = useKnowledgeDirectories();
  const openDirectory = directories.find((d) => d.id === requestedDirectoryId);
  // Only query IDs from the viewer's directory list, never raw URL input.
  const openDirectoryId = openDirectory?.id ?? null;
  useEffect(() => {
    if (
      requestedDirectoryId !== null &&
      !openDirectoryId &&
      hasDirectoryList &&
      !isFetchingDirectories
    ) {
      replaceLocation({ directoryId: null, page: "1" }, { history: "replace" });
    }
  }, [
    hasDirectoryList,
    isFetchingDirectories,
    openDirectoryId,
    replaceLocation,
    requestedDirectoryId,
  ]);
  const {
    data,
    isFetching: isLoading,
    isLoadingError,
    refetch,
  } = useKnowledgeFiles({
    limit: pageSize,
    offset,
    // At the top level only unfiled documents are listed inline; a directory's
    // contents appear when you open it, so nothing is shown twice.
    directoryId: openDirectoryId ?? ROOT_DIRECTORY,
    search: search || undefined,
    labels: labelsFilter,
    access,
    sharedWith,
    owner,
  });

  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkVisibilityOpen, setBulkVisibilityOpen] = useState(false);
  const bulkDelete = useBulkDeleteKnowledgeItems();
  const deleteFile = useDeleteKnowledgeFile();
  const deleteDirectory = useDeleteKnowledgeDirectory();

  const files = useMemo(() => data?.data ?? [], [data?.data]);

  const rows: Row[] = useMemo(() => {
    const fileRows: Row[] = files.map((file) => ({
      kind: "file",
      id: `file:${file.id}`,
      file,
    }));
    if (openDirectoryId) return fileRows;

    // Directories are held client-side (there are few, and they are needed for
    // the move and upload pickers), so the search term has to be applied to
    // them here — the server only filters the documents. Without this, a search
    // that matches one document still lists every directory beside it.
    const term = search.trim().toLowerCase();
    const matching = term
      ? directories.filter((directory) =>
          directory.name.toLowerCase().includes(term),
        )
      : directories;

    return [
      ...matching.map((directory): Row => ({
        kind: "directory",
        id: `dir:${directory.id}`,
        directory,
      })),
      ...fileRows,
    ];
  }, [directories, files, openDirectoryId, search]);

  /**
   * An escalation is remembered as the view it was made in, so opening a
   * different directory or changing the search drops it rather than silently
   * re-pointing "all 40 documents" at a different 40.
   */
  const viewSignature = JSON.stringify({
    openDirectoryId,
    search,
    labelsFilter,
    access,
    sharedWith,
    owner,
  });
  const [escalatedFor, setEscalatedFor] = useState<string | null>(null);
  const [selectionDirectoryId, setSelectionDirectoryId] =
    useState(openDirectoryId);
  // Back and Forward change the directory without going through a click handler.
  if (selectionDirectoryId !== openDirectoryId) {
    setSelectionDirectoryId(openDirectoryId);
    setRowSelection({});
    setEscalatedFor(null);
  }
  const allMatchingSelected = escalatedFor === viewSignature;
  const { effectiveRowSelection, onRowSelectionChange } =
    useControlledRowSelection({
      rowSelection,
      setRowSelection,
      rows,
      getRowId: (row) => row.id,
      allMatchingSelected,
      clearEscalation: () => setEscalatedFor(null),
    });

  const selectedIds = useMemo(
    () =>
      Object.keys(effectiveRowSelection).filter(
        (id) => effectiveRowSelection[id],
      ),
    [effectiveRowSelection],
  );
  const selectedFileIds = selectedIds
    .filter((id) => id.startsWith("file:"))
    .map((id) => id.slice(5));
  const selectedDirectoryIds = selectedIds
    .filter((id) => id.startsWith("dir:"))
    .map((id) => id.slice(4));

  /**
   * How many DOCUMENTS the selection resolves to — not how many rows are
   * ticked. Selecting an empty directory used to look like a valid selection
   * and then fail with "no files were selected", which is true and useless.
   */
  const selectedFileCount =
    selectedFileIds.length +
    selectedDirectoryIds.reduce(
      (total, id) =>
        total + (directories.find((d) => d.id === id)?.fileCount ?? 0),
      0,
    );

  const { data: allMatchingFiles, isFetching: isFetchingAllMatching } =
    useAllMatchingKnowledgeFiles(
      {
        directoryId: openDirectoryId ?? ROOT_DIRECTORY,
        search: search || undefined,
        labels: labelsFilter,
        access,
        sharedWith,
        owner,
      },
      { enabled: allMatchingSelected },
    );

  /**
   * What the action actually runs on. An escalation promised "every document
   * in this view", so it resolves to those documents alone — the ticked
   * directories are dropped rather than added on top, which would act on more
   * than the offer named.
   */
  const escalatedFileIds = allMatchingSelected
    ? (allMatchingFiles ?? []).map((file) => file.id)
    : null;
  /**
   * The ticked rows tagged with which route acts on them. An escalation
   * resolved to documents alone, so it contributes no directories.
   */
  const selectionItems: KnowledgeSelectionItem[] = allMatchingSelected
    ? (allMatchingFiles ?? []).map((file) => ({
        kind: "file" as const,
        id: file.id,
        name: file.filename,
      }))
    : [
        ...rows
          .filter(
            (row) => row.kind === "directory" && effectiveRowSelection[row.id],
          )
          .map((row) => ({
            kind: "directory" as const,
            id: row.id.slice(4),
            name: row.kind === "directory" ? row.directory.name : "",
          })),
        ...rows
          .filter((row) => row.kind === "file" && effectiveRowSelection[row.id])
          .map((row) => ({
            kind: "file" as const,
            id: row.id.slice(5),
            name: row.kind === "file" ? row.file.filename : "",
          })),
      ];

  const actionFileIds = escalatedFileIds ?? selectedFileIds;
  const permissionSelection = useKnowledgePermissionSelection(
    selectionItems,
    bulkVisibilityOpen,
  );
  const actionDirectoryIds = escalatedFileIds ? [] : selectedDirectoryIds;
  const actionDocumentCount = escalatedFileIds
    ? escalatedFileIds.length
    : selectedFileCount;

  // Stable so the columns memo can depend on it without rebuilding every render.
  const clearSelection = useCallback(() => {
    setRowSelection({});
    setEscalatedFor(null);
  }, []);

  const hasActiveFilters = Boolean(
    search || labelsFilter || hasActiveScopeFilters,
  );
  const clearFilters = useCallback(() => {
    setSearch("");
    updateQueryParams({
      labels: null,
      ...Object.fromEntries(
        RESOURCE_ACCESS_FILTER_PARAMS.map((param) => [param, null]),
      ),
      page: "1",
    });
  }, [updateQueryParams]);

  const columns: ColumnDef<Row>[] = useMemo(
    () => [
      createSelectColumn<Row>({
        rowLabel: (row) =>
          `Select ${
            row.kind === "directory" ? row.directory.name : row.file.filename
          }`,
        allLabel: "Select all files and directories on this page",
      }),
      {
        id: "name",
        header: "Name",
        size: 42,
        minSize: 260,
        cell: ({ row }) => {
          if (row.original.kind === "directory") {
            const directory = row.original.directory;
            return (
              <UnstyledButton
                type="button"
                onClick={() =>
                  updateQueryParams({ directoryId: directory.id, page: "1" })
                }
                className="flex w-full min-w-0 items-center gap-2 text-left font-medium hover:underline"
              >
                <Folder className="h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="truncate" title={directory.name}>
                  {directory.name}
                </span>
                <span className="shrink-0 text-muted-foreground text-xs">
                  {directory.fileCount}
                </span>
              </UnstyledButton>
            );
          }
          const file = row.original.file;
          return (
            // Opens the document itself — PDFs in the browser's viewer, text
            // and images inline — so checking what a file says never requires
            // downloading it.
            <UnstyledButton
              type="button"
              className="flex w-full min-w-0 items-center gap-2 text-left"
              onClick={() =>
                setPreviewFile({
                  name: file.filename,
                  mimeType: file.mimeType,
                  contentUrl: `/api/knowledge-files/${file.id}/content`,
                })
              }
            >
              <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span
                className="truncate font-medium underline-offset-4 hover:underline"
                title={file.filename}
              >
                {file.filename}
              </span>
              <LabelTags labels={file.labels} />
            </UnstyledButton>
          );
        },
      },

      {
        id: "knowledgeBases",
        header: "Knowledge bases",
        size: 24,
        minSize: 170,
        cell: ({ row }) => {
          if (row.original.kind === "directory") {
            return <span className="text-muted-foreground text-sm">—</span>;
          }
          const bases = row.original.file.knowledgeBases ?? [];
          if (bases.length === 0) {
            // Stored is not the same as retrievable, and that difference is the
            // whole point of this page.
            return (
              <span className="text-muted-foreground text-sm">Not indexed</span>
            );
          }
          return (
            <span className="truncate text-sm">
              {bases.map((base) => base.name).join(", ")}
            </span>
          );
        },
      },
      {
        id: "uploaded",
        header: "Added",
        size: 10,
        minSize: 110,
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-muted-foreground text-sm">
            {formatRelativeTimeFromNow(
              row.original.kind === "directory"
                ? row.original.directory.createdAt
                : row.original.file.createdAt,
            )}
          </span>
        ),
      },
      {
        id: "actions",
        header: "Actions",
        // Pixel-sized like every other table's actions column, so the icon
        // buttons never clip while the sized columns scale.
        size: 110,
        enableHiding: false,
        cell: ({ row }) => {
          const item = row.original;
          if (item.kind === "directory") {
            return (
              <TableRowActions
                itemName={item.directory.name}
                actions={[
                  {
                    icon: <Pencil className="h-4 w-4" />,
                    label: "Edit",
                    permissions: { knowledgeSource: ["update"] },
                    onClick: () =>
                      setDirectoryDialog({
                        open: true,
                        directory: item.directory,
                      }),
                  },
                  {
                    icon: <Trash2 className="h-4 w-4" />,
                    label: "Delete",
                    variant: "destructive",
                    permissions: { knowledgeSource: ["delete"] },
                    onClick: () => deleteDirectory.mutate(item.directory.id),
                  },
                ]}
              />
            );
          }
          const lockedReason = iacManagedLockReason(
            item.file.labels,
            iacManagedLabel,
          );
          const lockedState = lockedReason
            ? { disabled: true, disabledTooltip: lockedReason }
            : {};
          return (
            <TableRowActions
              itemName={item.file.filename}
              actions={[
                {
                  icon: <Pencil className="h-4 w-4" />,
                  label: "Edit",
                  permissions: { knowledgeSource: ["update"] },
                  ...lockedState,
                  onClick: () => setEditFile(item.file),
                },
                {
                  icon: <Trash2 className="h-4 w-4" />,
                  label: "Delete",
                  variant: "destructive",
                  permissions: { knowledgeSource: ["delete"] },
                  ...lockedState,
                  onClick: () => deleteFile.mutate(item.file.id),
                },
              ]}
            />
          );
        },
      },
    ],
    [deleteFile, deleteDirectory, updateQueryParams, iacManagedLabel],
  );

  return (
    <KnowledgePageLayout
      title="Files"
      description="Documents uploaded directly — no connector needed. Add them to a knowledge base to make them retrievable by your agents."
      createLabel="Upload"
      trailingActions={<ResourceListActions resource="knowledgeFile" />}
      onCreateClick={() => setUploadOpen(true)}
      // Only at the top level: directories are flat, so inside one there is no
      // sub-directory to create — the button would silently make a sibling you
      // cannot see from here.
      extraActions={
        openDirectoryId ? undefined : (
          <PermissionButton
            permissions={{ knowledgeSource: ["create"] }}
            variant="secondary"
            size="icon"
            aria-label="New directory"
            tooltip="New directory"
            onClick={() => setDirectoryDialog({ open: true })}
          >
            <FolderPlus className="h-4 w-4" />
          </PermissionButton>
        )
      }
      isPending={
        (isLoading && files.length === 0) ||
        (Boolean(requestedDirectoryId) &&
          !openDirectory &&
          isFetchingDirectories)
      }
    >
      <BulkActionsScope>
        <CollectionFilters>
          <FilterBar
            leading
            onClearFilters={hasActiveFilters ? clearFilters : undefined}
            search={
              <SearchInput
                isLoading={isLoading}
                value={search}
                onSearchChange={(value) => {
                  setSearch(value);
                  updateQueryParams({ page: "1" });
                }}
                // The term lives in local state and the page reset is handled just
                // above, so the component's own query-param sync would only add a
                // second router push per keystroke.
                syncQueryParams={false}
                placeholder="Search documents…"
                className={filterSearchClass}
              />
            }
          >
            {openDirectoryId ? (
              <Button
                variant="ghost"
                size="sm"
                className="-ml-2"
                onClick={() =>
                  updateQueryParams({ directoryId: null, page: "1" })
                }
              >
                <ChevronLeft className="mr-1 h-4 w-4" />
                <span>All files</span>
              </Button>
            ) : null}
            {openDirectory && (
              <span className="font-medium text-sm">{openDirectory.name}</span>
            )}

            <ResourceAccessFilter resource="knowledgeFile" noun="documents" />
            <EntityLabelFilter
              useLabelKeys={useKnowledgeFileLabelKeys}
              useLabelValues={useKnowledgeFileLabelValues}
              className={filterControlClass({
                active: Boolean(labelsFilter),
              })}
            />
          </FilterBar>
        </CollectionFilters>

        {/* Visibility follows the ticked rows, not the document count: picking
            an empty directory selects something the bar has to be able to
            report on and clear, even though it resolves to no documents. */}
        <BulkActions
          count={allMatchingSelected ? actionDocumentCount : selectedIds.length}
          noun="document"
          label={`${actionDocumentCount} ${
            actionDocumentCount === 1 ? "document" : "documents"
          } selected`}
          onClear={clearSelection}
          busy={isFetchingAllMatching}
          selectAllMatching={{
            // Documents only. Directories arrive whole rather than a page at a
            // time, so none of them are hidden behind this offer.
            total: data?.pagination?.total ?? 0,
            pageFullySelected:
              rows.length > 0 && selectedIds.length === rows.length,
            active: allMatchingSelected,
            onSelectAll: () => setEscalatedFor(viewSignature),
            matchDescription: search
              ? "match this search query"
              : "are in this view",
          }}
        >
          <PermissionButton
            permissions={{ knowledgeSource: ["update"] }}
            variant="outline"
            size="sm"
            disabled={actionDocumentCount === 0}
            onClick={() => setBulkVisibilityOpen(true)}
          >
            <Pencil className="h-4 w-4" />
            <span>Add access</span>
          </PermissionButton>
          <PermissionButton
            permissions={{ knowledgeSource: ["delete"] }}
            variant="destructive"
            size="sm"
            onClick={() => setBulkDeleteOpen(true)}
          >
            <Trash2 className="h-4 w-4" />
            <span>Delete</span>
          </PermissionButton>
          <PermissionButton
            permissions={{ knowledgeSource: ["update"] }}
            size="sm"
            // An empty directory resolves to nothing, so the action is
            // refused here rather than by an error that contradicts the
            // "selected" count next to it.
            disabled={actionDocumentCount === 0}
            tooltip={
              actionDocumentCount === 0
                ? "The selected directories have no documents in them yet."
                : undefined
            }
            onClick={() => setAddToKbOpen(true)}
          >
            <span>Add to knowledge base</span>
          </PermissionButton>
        </BulkActions>

        {isLoadingError ? (
          <QueryLoadError
            title="Could not load documents"
            onRetry={() => refetch()}
          />
        ) : (
          <DataTable
            columns={columns}
            data={rows}
            isLoading={isLoading}
            emptyIcon={Files}
            emptyMessage={
              openDirectoryId
                ? "This directory is empty. Upload a document into it to get started."
                : "No documents yet. Upload one to make it available to your agents."
            }
            getRowId={(row) => row.id}
            // The bulk bar above already names the count.
            hideSelectedCount
            rowSelection={effectiveRowSelection}
            onRowSelectionChange={onRowSelectionChange}
            // Cell contents (badges, knowledge-base names) cannot shrink, so a
            // narrow viewport scrolls the table instead of wrapping headers one
            // letter per line.
            tableClassName="min-w-[900px]"
            manualPagination
            pagination={{
              pageIndex,
              pageSize,
              total: data?.pagination?.total ?? 0,
            }}
            onPaginationChange={setPagination}
          />
        )}
      </BulkActionsScope>

      <UploadFileDialog
        open={uploadOpen}
        onOpenChange={setUploadOpen}
        directories={directories}
        defaultDirectoryId={openDirectoryId}
      />
      <DirectoryDialog
        open={directoryDialog.open}
        onOpenChange={(open) => setDirectoryDialog({ open })}
        directory={directoryDialog.directory}
      />
      <EditFileDialog
        open={!!editFile}
        onOpenChange={(open) => !open && setEditFile(undefined)}
        file={editFile}
        directories={directories}
      />
      <FilePreviewDialog
        open={!!previewFile}
        onOpenChange={(open) => !open && setPreviewFile(undefined)}
        file={previewFile}
      />
      {bulkDeleteOpen && (
        <DeleteConfirmDialog
          open={bulkDeleteOpen}
          onOpenChange={setBulkDeleteOpen}
          title="Delete selection"
          description={`Delete ${selectionItems.length} ${
            selectionItems.length === 1 ? "item" : "items"
          }? Deleting a directory takes the documents inside it too.`}
          isPending={bulkDelete.isPending}
          onConfirm={() => {
            bulkDelete.mutate(selectionItems, {
              onSuccess: (outcome) => {
                reportBulkOutcome({
                  outcome,
                  verb: "Deleted",
                  failureVerb: "delete",
                  noun: "item",
                });
                setBulkDeleteOpen(false);
                if (outcome.failed.length === 0) clearSelection();
              },
            });
          }}
          confirmLabel="Delete"
          pendingLabel="Deleting..."
        />
      )}

      {bulkVisibilityOpen && (
        <BulkResourceAccessDialog
          resource="knowledgeFile"
          items={permissionSelection.data ?? []}
          isLoading={permissionSelection.isLoading}
          loadError={permissionSelection.error}
          onRetry={() => {
            void permissionSelection.refetch();
          }}
          open={bulkVisibilityOpen}
          onOpenChange={setBulkVisibilityOpen}
          onApplied={clearSelection}
        />
      )}

      <AddToKnowledgeBaseDialog
        open={addToKbOpen}
        onOpenChange={setAddToKbOpen}
        fileIds={actionFileIds}
        directoryIds={actionDirectoryIds}
        documentCount={actionDocumentCount}
        onIndexed={clearSelection}
      />
    </KnowledgePageLayout>
  );
}
