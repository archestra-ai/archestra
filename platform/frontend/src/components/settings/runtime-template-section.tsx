"use client";

import {
  type AgentCatalogId,
  agentRuntimePermissionScope,
} from "@archestra/shared";
import { closestCenter, DndContext } from "@dnd-kit/core";
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  Box,
  ChevronDown,
  GripVertical,
  MoreHorizontal,
  Pencil,
  Plus,
  X,
} from "lucide-react";
import { useId } from "react";
import { AgentIcon } from "@/components/agent-icon";
import { CatalogAgentIcon } from "@/components/agent-pages/agent-catalog";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { QueryLoadError } from "@/components/query-load-error";
import {
  BuiltInRuntimeDialog,
  CustomRuntimeDialog,
  RuntimeKindLabel,
} from "@/components/settings/runtime-template-dialogs";
import {
  type RuntimeTemplateRow,
  useRuntimeTemplates,
  withRuntimeOrder,
} from "@/components/settings/use-runtime-templates";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { cn } from "@/lib/utils/tailwind";

type Row = RuntimeTemplateRow;

export function RuntimeTemplateSection({
  disabled = false,
}: {
  disabled?: boolean;
}) {
  const customImagesId = useId();
  const list = useRuntimeTemplates({ disabled });
  const {
    canUpdate,
    editable,
    visibleRows,
    removedRows,
    state,
    customImageHidden,
    sensors,
    onDragEnd,
    move,
    setAvailable,
    setCustomImageAvailable,
    editRuntime,
    setEditing,
    settings,
  } = list;
  return (
    <section id="popular-agents" className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <h3 className="text-sm font-medium">Available runtimes</h3>
          <p className="max-w-2xl text-sm text-muted-foreground">
            The runtimes people can pick when creating an agent. Who can use
            each one, and change its settings on their agents, is set in its
            permissions.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <ResourceListActions resource="agentRuntime" />
          {removedRows.length > 0 ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" variant="outline" disabled={!editable}>
                  <Plus />
                  <span>Add runtime</span>
                  <ChevronDown />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64">
                <DropdownMenuLabel>Removed runtimes</DropdownMenuLabel>
                {removedRows.map((row) => (
                  <DropdownMenuItem
                    key={row.id}
                    onSelect={() => setAvailable(row, true)}
                  >
                    <RuntimeMark row={row} />
                    <span className="min-w-0 flex-1 truncate" title={row.name}>
                      {row.name}
                    </span>
                    <Plus className="ml-auto size-3.5" />
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  disabled={state.templates.length >= 100}
                  onSelect={() => setEditing("new")}
                >
                  <Plus />
                  <span>Create custom runtime…</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            // With nothing to restore, the only choice is a custom runtime.
            <Button
              size="sm"
              variant="outline"
              disabled={!editable || state.templates.length >= 100}
              onClick={() => setEditing("new")}
            >
              <Plus />
              <span>Create custom runtime</span>
            </Button>
          )}
        </div>
      </div>
      {list.loadFailed ? (
        <QueryLoadError
          title="Could not load runtime templates"
          onRetry={list.retry}
        />
      ) : canUpdate && !settings.data ? (
        <Skeleton className="h-64 w-full" />
      ) : (
        <div className="overflow-hidden rounded-lg border bg-card">
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={onDragEnd}
          >
            <SortableContext
              items={visibleRows.map((row) => row.id)}
              strategy={verticalListSortingStrategy}
            >
              <ul className="divide-y" aria-label="Available runtimes">
                {visibleRows.map((row, index) => (
                  <RuntimeTemplateRow
                    key={row.id}
                    row={row}
                    disabled={!editable}
                    onMove={(direction) => move(index, index + direction)}
                    onRemove={() => setAvailable(row, false)}
                    onEdit={() => editRuntime(row.id)}
                  />
                ))}
              </ul>
            </SortableContext>
          </DndContext>
          {!visibleRows.length && (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">
              No runtimes offered. Add a runtime to get started.
            </p>
          )}
        </div>
      )}
      {/* Not a runtime: the choice to run an image that is none of them. */}
      <div className="flex items-center justify-between gap-4 rounded-lg border bg-card px-4 py-3">
        <div className="min-w-0 space-y-0.5">
          <Label htmlFor={customImagesId}>Allow custom images</Label>
          <p className="text-xs text-muted-foreground">
            Offers a Custom image choice when creating an agent, for people who
            can configure any runtime to run their own container image and
            command. Turning it off keeps existing agents as they are.
          </p>
        </div>
        <Switch
          id={customImagesId}
          checked={!customImageHidden}
          disabled={!editable}
          onCheckedChange={setCustomImageAvailable}
        />
      </div>
      <RuntimeTemplateDialogs list={list} />
    </section>
  );
}

function RuntimeTemplateRow({
  row,
  disabled,
  onMove,
  onRemove,
  onEdit,
}: {
  row: Row;
  disabled: boolean;
  onMove: (direction: number) => void;
  onRemove: () => void;
  onEdit: () => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: row.id, disabled });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cn(
        "group flex items-center gap-2 bg-card py-2.5 pl-1.5 pr-2",
        isDragging && "relative z-10 shadow-md",
      )}
    >
      <UnstyledButton
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        disabled={disabled}
        aria-label={`Reorder ${row.name}`}
        className="flex size-5 shrink-0 touch-none cursor-grab items-center justify-center rounded-sm text-muted-foreground/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing disabled:cursor-not-allowed"
        onKeyDown={(event) => {
          if (!isDragging && ["ArrowUp", "ArrowDown"].includes(event.key)) {
            event.preventDefault();
            onMove(event.key === "ArrowUp" ? -1 : 1);
          } else listeners?.onKeyDown?.(event);
        }}
      >
        <GripVertical className="size-3.5" />
      </UnstyledButton>
      <span className="flex size-7 shrink-0 items-center justify-center">
        <RuntimeMark row={row} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-sm font-medium" title={row.name}>
            {row.name}
          </span>
          <RuntimeKindLabel builtIn={row.builtIn} />
        </div>
        <div className="mt-0.5 flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          {row.description && (
            <span className="max-w-full truncate" title={row.description}>
              {row.description}
            </span>
          )}
          <span
            className="max-w-full truncate font-mono text-[11px] opacity-70"
            title={row.image}
          >
            {row.image}
          </span>
        </div>
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            disabled={disabled}
            size="icon-xs"
            variant="ghost"
            className="text-muted-foreground"
            aria-label={`Actions for ${row.name}`}
          >
            <MoreHorizontal className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={onEdit}>
            <Pencil className="size-3.5" />
            Edit runtime
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onRemove}>
            <X className="size-3.5" />
            Remove from list
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}

function RuntimeMark({ row }: { row: Row }) {
  if (row.builtIn)
    return <CatalogAgentIcon id={row.id as AgentCatalogId} size={19} />;
  return row.icon ? (
    <AgentIcon icon={row.icon} size={19} />
  ) : (
    <Box className="size-4 text-muted-foreground" />
  );
}

/** The open runtime editor, if any, of a `useRuntimeTemplates` list. */
export function RuntimeTemplateDialogs({
  list,
}: {
  list: ReturnType<typeof useRuntimeTemplates>;
}) {
  const {
    editing,
    editingBuiltIn,
    setEditing,
    closeEditor,
    commit,
    state,
    images,
    rows,
    visibleRows,
    removedRows,
    settings,
  } = list;
  const save = { isPending: list.isSaving };
  return (
    <>
      {editingBuiltIn !== null && (
        <BuiltInRuntimeDialog
          id={editingBuiltIn}
          scope={agentRuntimePermissionScope({
            kind: "built-in",
            id: editingBuiltIn,
          })}
          isSaving={save.isPending}
          image={images[editingBuiltIn]}
          value={state.builtIns?.[editingBuiltIn]}
          onClose={closeEditor}
          onSave={(builtIn, onSaved) =>
            commit(
              {
                ...state,
                builtIns: { ...state.builtIns, [editingBuiltIn]: builtIn },
              },
              onSaved,
            )
          }
        />
      )}
      {editing !== null && (
        <CustomRuntimeDialog
          key={editing === "new" ? "new" : editing.id}
          template={editing === "new" ? null : editing}
          savedScope={
            editing !== "new" &&
            settings.data?.templates.some((item) => item.id === editing.id)
              ? editing.id
              : null
          }
          isSaving={save.isPending}
          names={rows
            .filter((row) => row.id !== (editing === "new" ? null : editing.id))
            .map((row) => row.name)}
          onClose={closeEditor}
          onSave={(template, onSaved) => {
            const next = {
              ...state,
              templates:
                editing === "new"
                  ? [...state.templates, template]
                  : state.templates.map((item) =>
                      item.id === template.id ? template : item,
                    ),
            };
            commit(
              editing === "new"
                ? withRuntimeOrder(next, [
                    ...visibleRows.map((row) => row.id),
                    template.id,
                    ...removedRows.map((row) => row.id),
                  ])
                : next,
              () => {
                // A runtime just added has no agents to update.
                if (editing === "new") {
                  setEditing(null);
                  return;
                }
                setEditing(template);
                onSaved();
              },
            );
          }}
        />
      )}
    </>
  );
}
