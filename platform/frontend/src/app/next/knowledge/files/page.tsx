"use client";

import {
  ChevronLeft,
  FileText,
  Folder,
  FolderPlus,
  MoreHorizontal,
  Pencil,
  Trash2,
  Upload,
} from "lucide-react";
import { useEffect, useState } from "react";
import { AddToKnowledgeBaseDialog } from "@/app/knowledge/files/_parts/add-to-knowledge-base-dialog";
import { DirectoryDialog } from "@/app/knowledge/files/_parts/directory-dialog";
import { EditFileDialog } from "@/app/knowledge/files/_parts/edit-file-dialog";
import { UploadFileDialog } from "@/app/knowledge/files/_parts/upload-file-dialog";
import { BulkResourceAccessDialog } from "@/components/bulk-resource-access-dialog";
import {
  FilePreviewDialog,
  type PreviewableDocument,
} from "@/components/files/file-preview-dialog";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { Button, PlainButton } from "@/components/kit/button";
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
import { RESOURCE_ACCESS_FILTER_PARAMS } from "@/components/resource-access-filter";
import { useScopeFilterParams } from "@/components/resource-scope-filter";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { reportBulkOutcome } from "@/lib/bulk-action";
import {
  useKnowledgeFileLabelKeys,
  useKnowledgeFileLabelValues,
} from "@/lib/entity-labels.query";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import {
  iacManagedLockReason,
  useIacManagedLabel,
} from "@/lib/hooks/use-iac-managed-lock";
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
import { cn } from "@/lib/utils/tailwind";
import {
  EmbeddingRequiredCard,
  KnowledgePage,
  useKnowledgeConfigured,
} from "../_parts/knowledge-page";
import { useRowSelection } from "../_parts/use-row-selection";

/**
 * Directories and the top level's loose files share one table; opening a
 * directory lists its files. Directories are flat, so there is no deeper.
 */
type Row =
  | { kind: "directory"; id: string; directory: KnowledgeDirectory }
  | { kind: "file"; id: string; file: KnowledgeFile };

/** The knowledge bases leave first as the card narrows, then the date. */
const COLUMN = {
  knowledgeBases: "w-[176px] hidden @[32rem]:table-cell",
  added: "w-[112px] hidden @2xl:table-cell",
};

const NO_DOCUMENTS_REASON =
  "The selected directories have no documents in them yet.";

/** /next: Knowledge's Files, documents uploaded without a connector. */
export default function NextKnowledgeFilesPage() {
  const {
    searchParams,
    pageIndex,
    pageSize,
    offset,
    setFilters,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams();
  const search = searchParams.get("search") || "";
  const labels = searchParams.get("labels") || undefined;
  // The access filters narrow documents; directories arrive whole.
  const { hasActiveScopeFilters, access, sharedWith, owner } =
    useScopeFilterParams();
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
  const iacManagedLabel = useIacManagedLabel();

  // ===== Where we are =====
  const requestedDirectoryId = searchParams.get("directoryId");
  const directoriesQuery = useKnowledgeDirectories();
  const directories = directoriesQuery.data ?? [];
  const openDirectory = directories.find(
    (directory) => directory.id === requestedDirectoryId,
  );
  // Only ids from the viewer's own directory list reach the query.
  const openDirectoryId = openDirectory?.id ?? null;
  // A directory that is gone (or never was) drops back to the top level.
  useEffect(() => {
    if (
      requestedDirectoryId !== null &&
      !openDirectoryId &&
      directoriesQuery.isSuccess &&
      !directoriesQuery.isFetching
    ) {
      updateQueryParams({ directoryId: null, page: null });
    }
  }, [
    requestedDirectoryId,
    openDirectoryId,
    directoriesQuery.isSuccess,
    directoriesQuery.isFetching,
    updateQueryParams,
  ]);
  const openFolder = (id: string | null) =>
    setFilters({ directoryId: id, search: null });

  const listParams = {
    // At the top level only loose files are listed; a directory's files show
    // when it is opened, so nothing appears twice.
    directoryId: openDirectoryId ?? ROOT_DIRECTORY,
    search: search || undefined,
    labels,
    access,
    sharedWith,
    owner,
  };
  const query = useKnowledgeFiles({ limit: pageSize, offset, ...listParams });
  const files = query.data?.data ?? [];
  const total = query.data?.pagination?.total ?? 0;

  // The server searches documents; the few directories are searched here.
  const term = search.trim().toLowerCase();
  const directoryRows: Row[] = openDirectoryId
    ? []
    : directories
        .filter(
          (directory) => !term || directory.name.toLowerCase().includes(term),
        )
        .map((directory) => ({
          kind: "directory",
          id: `dir:${directory.id}`,
          directory,
        }));
  const rows: Row[] = [
    ...directoryRows,
    ...files.map((file): Row => ({
      kind: "file",
      id: `file:${file.id}`,
      file,
    })),
  ];
  const filtered = Boolean(search || labels || hasActiveScopeFilters);
  const clearFilters = () =>
    setFilters({
      search: null,
      labels: null,
      ...Object.fromEntries(
        RESOURCE_ACCESS_FILTER_PARAMS.map((param) => [param, null]),
      ),
    });

  // ===== Selection =====
  // Opening another directory (by click, Back or Forward) starts it over.
  const selection = useRowSelection({
    ids: rows.map((row) => row.id),
    signature: JSON.stringify(listParams),
  });
  const [selectionDirectoryId, setSelectionDirectoryId] =
    useState(openDirectoryId);
  if (selectionDirectoryId !== openDirectoryId) {
    setSelectionDirectoryId(openDirectoryId);
    selection.clear();
  }
  const allMatching = useAllMatchingKnowledgeFiles(listParams, {
    enabled: selection.allMatching,
  });
  // "All matching" promised every document in the view, so it resolves to
  // those documents alone, never to the ticked directories as well.
  const selectionItems: KnowledgeSelectionItem[] = selection.allMatching
    ? (allMatching.data ?? []).map((file) => ({
        kind: "file" as const,
        id: file.id,
        name: file.filename,
      }))
    : rows
        .filter((row) => selection.isChecked(row.id))
        .map((row) =>
          row.kind === "directory"
            ? {
                kind: "directory" as const,
                id: row.directory.id,
                name: row.directory.name,
              }
            : {
                kind: "file" as const,
                id: row.file.id,
                name: row.file.filename,
              },
        );
  const fileIds = selectionItems
    .filter((item) => item.kind === "file")
    .map((item) => item.id);
  const directoryIds = selectionItems
    .filter((item) => item.kind === "directory")
    .map((item) => item.id);
  // Documents, not rows: an empty directory resolves to nothing.
  const documentCount =
    fileIds.length +
    directoryIds.reduce(
      (sum, id) =>
        sum +
        (directories.find((directory) => directory.id === id)?.fileCount ?? 0),
      0,
    );

  // ===== Dialogs =====
  const [uploading, setUploading] = useState(false);
  const [directoryDialog, setDirectoryDialog] = useState<{
    open: boolean;
    directory?: KnowledgeDirectory;
  }>({ open: false });
  const [editFile, setEditFile] = useState<KnowledgeFile>();
  const [preview, setPreview] = useState<PreviewableDocument>();
  const [deleting, setDeleting] = useState<Row | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [bulkAccess, setBulkAccess] = useState(false);
  const [addingToKb, setAddingToKb] = useState(false);
  const deleteFile = useDeleteKnowledgeFile();
  const deleteDirectory = useDeleteKnowledgeDirectory();
  const bulkDelete = useBulkDeleteKnowledgeItems();
  const permissionSelection = useKnowledgePermissionSelection(
    selectionItems,
    bulkAccess,
  );

  // ===== Filters =====
  const accessCategories = useAccessFilterCategories({
    resource: "knowledgeFile",
    onChange: (updates) => setFilters(updates),
  });
  const labelsCategory = useLabelsFilterCategory({
    labelsParam: labels,
    useLabelKeys: useKnowledgeFileLabelKeys,
    useLabelValues: useKnowledgeFileLabelValues,
    onChange: (next) => setFilters({ labels: next }),
  });

  const loaded = query.isSuccess && directoriesQuery.isSuccess;
  const nothingYet = loaded && rows.length === 0 && !filtered && !openDirectory;
  const blocked = ready && !configured;

  return (
    <KnowledgePage
      tab="files"
      actions={
        <>
          <ResourceListActions resource="knowledgeFile" />
          {ready && configured && (
            <>
              {/* Directories are flat: inside one, a new one would be a
                  sibling you can't see from here. */}
              {!openDirectoryId && canCreate && (
                <Tooltip content="New directory">
                  <Button
                    type="button"
                    icon
                    aria-label="New directory"
                    onClick={() => setDirectoryDialog({ open: true })}
                  >
                    <FolderPlus />
                  </Button>
                </Tooltip>
              )}
              <UploadButton
                canCreate={canCreate}
                onClick={() => setUploading(true)}
              />
            </>
          )}
        </>
      }
    >
      {blocked ? (
        <EmbeddingRequiredCard />
      ) : query.isLoadingError ? (
        <LoadError
          title="Couldn't load your files"
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : nothingYet ? (
        <EmptyCard
          icon={FileText}
          title="No files yet"
          description="Upload documents here, no connector needed, then add them to a knowledge base so your agents can search them."
          action={
            canCreate ? (
              <Button
                type="button"
                variant="primary"
                onClick={() => setUploading(true)}
              >
                <Upload />
                <span>Upload files</span>
              </Button>
            ) : undefined
          }
        />
      ) : (
        loaded && (
          <section aria-label="Files" className="flex flex-col gap-3">
            {openDirectory && (
              <div className="flex min-w-0 items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  className="-ml-2"
                  onClick={() => openFolder(null)}
                >
                  <ChevronLeft />
                  <span>All files</span>
                </Button>
                <span aria-hidden className="text-muted-foreground">
                  /
                </span>
                <h2 className="flex min-w-0 items-center gap-2 text-sm font-medium text-strong">
                  <Folder
                    aria-hidden
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                  <Truncate>{openDirectory.name}</Truncate>
                </h2>
              </div>
            )}
            <FilterBar
              search={{
                value: search,
                onChange: (value) => setFilters({ search: value || null }),
                placeholder: openDirectory
                  ? `Search ${openDirectory.name}`
                  : "Search files",
                loading: query.isFetching,
              }}
              categories={[...accessCategories, labelsCategory]}
              trailing={
                <SelectionBar
                  count={selection.checkedIds.length}
                  onClear={selection.clear}
                  selectAllMatching={{
                    // Documents only: directories are never paged away.
                    total,
                    active: selection.allMatching,
                    pageFullySelected: selection.pageFullySelected,
                    onSelectAll: selection.selectAllMatching,
                  }}
                >
                  {canUpdate && (
                    <DocumentAction
                      documentCount={documentCount}
                      busy={allMatching.isFetching}
                      onClick={() => setBulkAccess(true)}
                    >
                      Add access
                    </DocumentAction>
                  )}
                  {canUpdate && (
                    <DocumentAction
                      documentCount={documentCount}
                      busy={allMatching.isFetching}
                      onClick={() => setAddingToKb(true)}
                    >
                      Add to knowledge base
                    </DocumentAction>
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
                        <TableSelectAll
                          label="Select all files and directories on this page"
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
                        Name
                      </div>
                    </Th>
                    <Th className={COLUMN.knowledgeBases}>Knowledge bases</Th>
                    <Th className={COLUMN.added}>Added</Th>
                    <Th className="w-[96px] pr-4">
                      <span className="sr-only">Actions</span>
                    </Th>
                  </TableHeader>
                  <TableBody>
                    {rows.map((row) => (
                      <FileRow
                        key={row.id}
                        row={row}
                        checked={selection.isChecked(row.id)}
                        anySelected={selection.anySelected}
                        lockedReason={
                          row.kind === "file"
                            ? iacManagedLockReason(
                                row.file.labels,
                                iacManagedLabel,
                              )
                            : undefined
                        }
                        canUpdate={canUpdate === true}
                        canDelete={canDelete === true}
                        onShift={selection.setShift}
                        onCheck={(on) => selection.check(row.id, on)}
                        onOpen={() =>
                          row.kind === "directory"
                            ? openFolder(row.directory.id)
                            : setPreview({
                                name: row.file.filename,
                                mimeType: row.file.mimeType,
                                contentUrl: `/api/knowledge-files/${row.file.id}/content`,
                              })
                        }
                        onEdit={() =>
                          row.kind === "directory"
                            ? setDirectoryDialog({
                                open: true,
                                directory: row.directory,
                              })
                            : setEditFile(row.file)
                        }
                        onDelete={() => setDeleting(row)}
                      />
                    ))}
                  </TableBody>
                </Table>
              )}
              {rows.length === 0 &&
                (filtered ? (
                  <TableEmpty
                    title="No files match your filters"
                    description="Try another search or filter."
                    action={
                      <Button type="button" onClick={clearFilters}>
                        Clear filters
                      </Button>
                    }
                  />
                ) : (
                  <TableEmpty
                    title="This directory is empty"
                    description="Upload a document into it to get started."
                    action={
                      canCreate ? (
                        <Button
                          type="button"
                          onClick={() => setUploading(true)}
                        >
                          <Upload />
                          <span>Upload files</span>
                        </Button>
                      ) : undefined
                    }
                  />
                ))}
              <Pagination
                total={total}
                pageIndex={pageIndex}
                pageSize={pageSize}
                onChange={setPagination}
                noun="files"
              />
            </TableCard>
          </section>
        )
      )}

      <UploadFileDialog
        open={uploading}
        onOpenChange={setUploading}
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
        open={!!preview}
        onOpenChange={(open) => !open && setPreview(undefined)}
        file={preview}
      />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete ${
          deleting?.kind === "directory"
            ? deleting.directory.name
            : (deleting?.file.filename ?? "file")
        }?`}
        description={
          deleting?.kind === "directory"
            ? `The ${deleting.directory.fileCount} ${
                deleting.directory.fileCount === 1 ? "document" : "documents"
              } in it go too, and leave every knowledge base they are in.`
            : "It leaves every knowledge base it is in."
        }
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        isPending={deleteFile.isPending || deleteDirectory.isPending}
        onConfirm={async () => {
          if (!deleting) return;
          if (deleting.kind === "directory") {
            await deleteDirectory.mutateAsync(deleting.directory.id);
          } else {
            await deleteFile.mutateAsync(deleting.file.id);
          }
          setDeleting(null);
        }}
      />
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selectionItems.length} ${
          selectionItems.length === 1 ? "item" : "items"
        }?`}
        description="Deleting a directory takes the documents inside it too."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        isPending={bulkDelete.isPending}
        onConfirm={() =>
          bulkDelete.mutate(selectionItems, {
            onSuccess: (outcome) => {
              reportBulkOutcome({
                outcome,
                verb: "Deleted",
                failureVerb: "delete",
                noun: "item",
              });
              setBulkDeleting(false);
              if (outcome.failed.length === 0) selection.clear();
            },
          })
        }
      />
      {bulkAccess && (
        <BulkResourceAccessDialog
          resource="knowledgeFile"
          items={permissionSelection.data ?? []}
          isLoading={permissionSelection.isLoading}
          loadError={permissionSelection.error}
          onRetry={() => void permissionSelection.refetch()}
          open
          onOpenChange={setBulkAccess}
          onApplied={selection.clear}
        />
      )}
      <AddToKnowledgeBaseDialog
        open={addingToKb}
        onOpenChange={setAddingToKb}
        fileIds={fileIds}
        directoryIds={directoryIds}
        documentCount={documentCount}
        onIndexed={selection.clear}
      />
    </KnowledgePage>
  );
}

function UploadButton({
  canCreate,
  onClick,
}: {
  canCreate: boolean | undefined;
  onClick: () => void;
}) {
  if (canCreate === false) {
    return (
      <Tooltip content="You need permission to upload files">
        <Button variant="primary" type="button" aria-disabled>
          <Upload />
          <span>Upload</span>
        </Button>
      </Tooltip>
    );
  }
  return (
    <Button variant="primary" type="button" onClick={onClick}>
      <Upload />
      <span>Upload</span>
    </Button>
  );
}

/** A bulk action that needs documents: refused, with the reason, for empty directories. */
function DocumentAction({
  documentCount,
  busy,
  onClick,
  children,
}: {
  documentCount: number;
  busy: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  if (documentCount === 0) {
    return (
      <Tooltip content={NO_DOCUMENTS_REASON}>
        <SelectionAction aria-disabled>{children}</SelectionAction>
      </Tooltip>
    );
  }
  return (
    <SelectionAction disabled={busy} onClick={onClick}>
      {children}
    </SelectionAction>
  );
}

function FileRow({
  row,
  checked,
  anySelected,
  lockedReason,
  canUpdate,
  canDelete,
  onShift,
  onCheck,
  onOpen,
  onEdit,
  onDelete,
}: {
  row: Row;
  checked: boolean;
  anySelected: boolean;
  /** Managed as code: it can be read, not changed. */
  lockedReason: string | undefined;
  canUpdate: boolean;
  canDelete: boolean;
  onShift: (held: boolean) => void;
  onCheck: (on: boolean) => void;
  onOpen: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const isDirectory = row.kind === "directory";
  const name = isDirectory ? row.directory.name : row.file.filename;
  const editReason =
    lockedReason ??
    (canUpdate ? undefined : "You need permission to change files");
  const deleteReason =
    lockedReason ??
    (canDelete ? undefined : "You need permission to delete files");
  const bases = row.kind === "file" ? (row.file.knowledgeBases ?? []) : [];
  return (
    <Tr selected={checked}>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <span
            onPointerDownCapture={(event) => onShift(event.shiftKey)}
            onKeyDownCapture={(event) => onShift(event.shiftKey)}
          >
            <TableRowSelect
              icon={
                isDirectory ? <Folder aria-hidden /> : <FileText aria-hidden />
              }
              label={`Select ${name}`}
              checked={checked}
              anySelected={anySelected}
              onCheckedChange={onCheck}
            />
          </span>
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {/* A directory opens in place; a file opens its preview, so
                reading it never needs a download. */}
            <PlainButton
              onClick={onOpen}
              title={name}
              className="min-w-0 truncate text-left font-medium text-strong underline-offset-4 hover:underline"
            >
              {name}
            </PlainButton>
            {isDirectory ? (
              <span className="shrink-0 text-xs text-muted-foreground">
                {row.directory.fileCount}{" "}
                {row.directory.fileCount === 1 ? "file" : "files"}
              </span>
            ) : (
              <LabelTags labels={row.file.labels} />
            )}
          </div>
        </div>
      </Td>
      <Td className={COLUMN.knowledgeBases}>
        {isDirectory ? (
          <span className="text-muted-foreground">—</span>
        ) : bases.length === 0 ? (
          <span className="text-muted-foreground">Not indexed</span>
        ) : (
          <Truncate>{bases.map((base) => base.name).join(", ")}</Truncate>
        )}
      </Td>
      <Td className={cn("text-muted-foreground", COLUMN.added)}>
        {formatRelativeTimeFromNow(
          isDirectory ? row.directory.createdAt : row.file.createdAt,
          { strict: true },
        )}
      </Td>
      <Td actions className="pr-4">
        <div className={cn("flex justify-end", TABLE_ROW_ACTION_CLASS)}>
          {!editReason && (
            <Button
              variant="ghost"
              icon
              type="button"
              aria-label={`Edit ${name}`}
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
                aria-label={`More actions for ${name}`}
              >
                <MoreHorizontal />
              </Button>
            </MenuTrigger>
            <MenuContent align="end" className="w-64">
              <MenuItem icon={<Pencil />} reason={editReason} onSelect={onEdit}>
                Edit
              </MenuItem>
              <MenuItem
                destructive
                icon={<Trash2 />}
                reason={deleteReason}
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
