"use client";

import {
  type AgentCatalogId,
  DocsPage,
  formatMemory,
  getDocsUrl,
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
  GripVertical,
  Laptop,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import { siKubernetes } from "simple-icons";
import { toast } from "sonner";
import { RuntimeTierDialog } from "@/app/settings/agents/_parts/runtime-tier-dialog";
import { AgentIcon } from "@/components/agent-icon";
import { CatalogAgentIcon } from "@/components/agent-pages/agent-catalog";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import { HelpTip } from "@/components/kit/help-tip";
import { LoadError } from "@/components/kit/load-error";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import { Notice } from "@/components/kit/notice";
import {
  ROW_HANDLE_CLASS,
  RowList,
  RowListAdd,
  RowListItem,
} from "@/components/kit/row-list";
import { Section, SectionStack } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import {
  TABLE_ROW_ACTION_CLASS,
  Table,
  TableBody,
  TableCard,
  TableHeader,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Truncate } from "@/components/kit/truncate";
import {
  type RuntimeTierSize,
  runtimeTierSettingsAfter,
} from "@/components/runtime-tiers/runtime-tier-form";
import { RuntimeTemplateDialogs } from "@/components/settings/runtime-template-section";
import {
  type RuntimeTemplateRow,
  useRuntimeTemplates,
} from "@/components/settings/use-runtime-templates";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import {
  useAgentRuntimeTiers,
  useSaveAgentRuntimeTiers,
} from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import {
  DocsButton,
  ReadOnlyNotice,
  SettingsFrame,
  SwitchRow,
  useCanEditOrgSettings,
} from "../../_parts/settings-frame";

/**
 * Settings → Agents → Runtimes: the runtimes people can pick for an agent,
 * the compute tiers they run on, and the backend that hosts them. Every
 * change saves at once.
 */
export default function NextAgentRuntimesPage() {
  usePageTitle("Runtimes");
  const runtimeEnabled = useFeature("agentRuntime");
  const runtimeBackend = useFeature("agentRuntimeBackend");
  const onComputers = runtimeBackend?.name === "computer";
  const canEdit = useCanEditOrgSettings();
  return (
    <SettingsFrame
      title="Runtimes"
      actions={
        <>
          <DocsButton
            href={getDocsUrl(DocsPage.PlatformAgentRuntime)}
            label="How Agent Runtime works"
          />
          <ResourceListActions resource="agentRuntime" />
        </>
      }
    >
      <SectionStack>
        {runtimeEnabled === false && <RuntimeUnavailableNotice />}
        {canEdit === false && <ReadOnlyNotice />}
        <RuntimesSection disabled={runtimeEnabled !== true} />
        {runtimeBackend && !onComputers && (
          <TiersSection canEdit={canEdit === true && runtimeEnabled === true} />
        )}
        {runtimeBackend && (
          <Section title="Backend">
            <RowList>
              {onComputers ? (
                <RowListItem
                  icon={<Laptop aria-hidden />}
                  title="People's computers"
                  description="Each task runs on the computer of the person who starts it, with the Claude Code or Codex installed there."
                />
              ) : (
                <RowListItem
                  icon={
                    <svg
                      aria-hidden
                      viewBox="0 0 24 24"
                      fill={`#${siKubernetes.hex}`}
                    >
                      <path d={siKubernetes.path} />
                    </svg>
                  }
                  title="Kubernetes"
                  description="Runs each delegated task in an isolated Kubernetes Job. Set by the deployment."
                />
              )}
            </RowList>
          </Section>
        )}
      </SectionStack>
    </SettingsFrame>
  );
}

// === Internal helpers

function RuntimeUnavailableNotice() {
  const { data: canInspectCluster } = useHasPermissions({
    environment: ["update"],
  });
  return (
    <Notice
      tone="info"
      title="Some agent options are unavailable."
      action={
        canInspectCluster ? (
          <Button variant="secondary" size="sm" asChild>
            <a
              href={
                getFrontendDocsUrl(
                  `${DocsPage.PlatformAgentRuntime}/setup`,
                  "cluster-prerequisites",
                ) ?? undefined
              }
              target="_blank"
              rel="noopener noreferrer"
            >
              Set up Agent Runtime
            </a>
          </Button>
        ) : undefined
      }
    >
      {canInspectCluster
        ? "Agent Runtime has no Kubernetes cluster to run on."
        : "Ask an administrator to set up Agent Runtime."}
    </Notice>
  );
}

/** The runtimes people can pick when creating an agent, in their order. */
function RuntimesSection({ disabled }: { disabled: boolean }) {
  const list = useRuntimeTemplates({ disabled });
  const {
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
    createRuntime,
  } = list;
  const atLimit = state.templates.length >= 100;
  return (
    <Section title="Available runtimes">
      {list.loadFailed ? (
        <LoadError title="Couldn't load the runtimes" onRetry={list.retry} />
      ) : list.loading ? (
        <Skeleton className="h-64 w-full" />
      ) : (
        <div className="space-y-3">
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={onDragEnd}
          >
            <SortableContext
              items={visibleRows.map((row) => row.id)}
              strategy={verticalListSortingStrategy}
            >
              <RowList
                aria-label="Available runtimes"
                add={
                  editable && (
                    <Menu>
                      <MenuTrigger asChild>
                        <RowListAdd>Add runtime</RowListAdd>
                      </MenuTrigger>
                      <MenuContent align="start">
                        {removedRows.length > 0 && (
                          <>
                            <MenuLabel>Removed runtimes</MenuLabel>
                            {removedRows.map((row) => (
                              <MenuItem
                                key={row.id}
                                icon={<RuntimeMark row={row} />}
                                onSelect={() => setAvailable(row, true)}
                              >
                                {row.name}
                              </MenuItem>
                            ))}
                            <MenuSeparator />
                          </>
                        )}
                        <MenuItem
                          icon={<Plus />}
                          reason={
                            atLimit
                              ? "An organization has at most 100."
                              : undefined
                          }
                          onSelect={createRuntime}
                        >
                          Create custom runtime
                        </MenuItem>
                      </MenuContent>
                    </Menu>
                  )
                }
              >
                {visibleRows.map((row, index) => (
                  <RuntimeRow
                    key={row.id}
                    row={row}
                    disabled={!editable}
                    onMove={(direction) => move(index, index + direction)}
                    onRemove={() => setAvailable(row, false)}
                    onEdit={() => editRuntime(row.id)}
                  />
                ))}
              </RowList>
            </SortableContext>
          </DndContext>
          <RowList>
            <SwitchRow
              title="Allow custom images"
              description="People who can configure any runtime may run their own container image and command. Off keeps existing agents as they are."
              checked={!customImageHidden}
              disabled={!editable}
              onCheckedChange={setCustomImageAvailable}
            />
          </RowList>
        </div>
      )}
      <RuntimeTemplateDialogs list={list} />
    </Section>
  );
}

function RuntimeRow({
  row,
  disabled,
  onMove,
  onRemove,
  onEdit,
}: {
  row: RuntimeTemplateRow;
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
    <RowListItem
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cn("bg-card", isDragging && "relative z-10 shadow-md")}
      handle={
        !disabled && (
          <Button
            ref={setActivatorNodeRef}
            variant="ghost"
            size="sm"
            icon
            className={ROW_HANDLE_CLASS}
            aria-label={`Reorder ${row.name}`}
            {...attributes}
            {...listeners}
            onKeyDown={(event) => {
              if (!isDragging && ["ArrowUp", "ArrowDown"].includes(event.key)) {
                event.preventDefault();
                onMove(event.key === "ArrowUp" ? -1 : 1);
              } else listeners?.onKeyDown?.(event);
            }}
          >
            <GripVertical aria-hidden />
          </Button>
        )
      }
      icon={<RuntimeMark row={row} />}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <Truncate>{row.name}</Truncate>
          <Chip tone="muted">{row.builtIn ? "Maintained" : "Custom"}</Chip>
        </span>
      }
      description={
        <Truncate>
          {row.description ? `${row.description}. ` : ""}
          <span className="font-mono">{row.image}</span>
        </Truncate>
      }
      trailing={
        !disabled && (
          <Menu>
            <MenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                icon
                className="text-muted-foreground"
                aria-label={`Actions for ${row.name}`}
              >
                <MoreHorizontal aria-hidden />
              </Button>
            </MenuTrigger>
            <MenuContent align="end">
              <MenuItem icon={<Pencil />} onSelect={onEdit}>
                Edit runtime
              </MenuItem>
              <MenuItem icon={<X />} onSelect={onRemove}>
                Remove from list
              </MenuItem>
            </MenuContent>
          </Menu>
        )
      }
    />
  );
}

function RuntimeMark({ row }: { row: RuntimeTemplateRow }) {
  if (row.builtIn)
    return <CatalogAgentIcon id={row.id as AgentCatalogId} size={16} />;
  return row.icon ? <AgentIcon icon={row.icon} size={16} /> : <Box />;
}

/** Columns past the name drop as the card narrows, the least needed first. */
const COLUMN = {
  cpu: "hidden w-[96px] @min-[26rem]:table-cell",
  memory: "hidden w-[112px] @min-[33rem]:table-cell",
  disk: "hidden w-[96px] @min-[39rem]:table-cell",
  pools: "hidden w-[96px] @min-[45rem]:table-cell",
};

/** The compute tiers runtimes run on. Each change saves at once. */
function TiersSection({ canEdit }: { canEdit: boolean }) {
  const {
    data: resolved,
    isPending,
    isError,
    error,
    refetch,
  } = useAgentRuntimeTiers();
  const save = useSaveAgentRuntimeTiers();
  // The edited tier is kept through the dialog's exit animation, so its
  // title does not switch to "Create" while it closes.
  const [editing, setEditing] = useState<{
    tier: RuntimeTierSize | null;
    open: boolean;
  } | null>(null);
  const [deleting, setDeleting] = useState<RuntimeTierSize | null>(null);
  const [deleteFailure, setDeleteFailure] = useState<string | null>(null);
  const tiers = resolved?.tiers ?? [];
  const defaultTier = resolved?.defaultTier?.toLowerCase();
  const defaultWorkspaceGiB = resolved?.defaultWorkspaceGiB;

  const closeDelete = () => {
    setDeleting(null);
    setDeleteFailure(null);
  };
  const confirmDelete = async () => {
    if (!deleting || !resolved) return;
    try {
      await save.mutateAsync(
        runtimeTierSettingsAfter(resolved, {
          kind: "delete",
          name: deleting.name,
        }),
      );
      toast.success(`Tier ${deleting.name} deleted`);
      closeDelete();
    } catch (failure) {
      setDeleteFailure(
        failure instanceof Error && failure.message
          ? failure.message
          : "The tier could not be deleted",
      );
    }
  };

  return (
    <Section title="Tiers">
      {isError ? (
        <LoadError
          title="Couldn't load the tiers"
          error={error}
          onRetry={() => void refetch()}
        />
      ) : isPending ? (
        <Skeleton className="h-40 w-full" />
      ) : (
        <TableCard>
          <Table>
            <TableHeader>
              <Th>Tier</Th>
              <Th className={COLUMN.cpu}>CPU</Th>
              <Th className={COLUMN.memory}>Memory</Th>
              <Th className={COLUMN.disk}>Disk</Th>
              <Th className={COLUMN.pools}>
                <span className="inline-flex items-center gap-1">
                  Pools
                  <HelpTip topic="pooled tiers">
                    Agent runs start much quicker from a pool of runtime
                    instances, managed automatically. Pooled instances reserve
                    part of the cluster's capacity.
                  </HelpTip>
                </span>
              </Th>
              {canEdit && (
                <Th className="w-[56px]">
                  <span className="sr-only">Actions</span>
                </Th>
              )}
            </TableHeader>
            <TableBody>
              {tiers.map((tier) => {
                const isDefault = tier.name.toLowerCase() === defaultTier;
                const deleteReason = tierDeleteRefusal(tiers.length, isDefault);
                return (
                  <Tr key={tier.name}>
                    <Td>
                      <span className="flex min-w-0 items-center gap-2">
                        <Truncate className="font-medium text-strong">
                          {tier.name}
                        </Truncate>
                        {isDefault && <Chip tone="muted">Default</Chip>}
                      </span>
                    </Td>
                    <Td className={cn(COLUMN.cpu, "tabular-nums")}>
                      {tier.cpuRequest}
                      <span className="block text-xs text-muted-foreground">
                        {tier.cpuLimit === null
                          ? "No limit"
                          : `${tier.cpuLimit} limit`}
                      </span>
                    </Td>
                    <Td className={cn(COLUMN.memory, "tabular-nums")}>
                      {formatMemory(tier.memoryRequestMiB)}
                      <span className="block text-xs text-muted-foreground">
                        {formatMemory(tier.memoryLimitMiB)} limit
                      </span>
                    </Td>
                    <Td className={cn(COLUMN.disk, "tabular-nums")}>
                      {tier.workspaceGiB ?? defaultWorkspaceGiB} GiB
                      {tier.workspaceGiB === null && (
                        <span className="block text-xs text-muted-foreground">
                          Default
                        </span>
                      )}
                    </Td>
                    <Td
                      className={cn(
                        COLUMN.pools,
                        !tier.pooled && "text-muted-foreground",
                      )}
                    >
                      <span>{tier.pooled ? "Pooled" : "No"}</span>
                    </Td>
                    {canEdit && (
                      <Td actions className="pr-4">
                        <div
                          className={cn(
                            "flex justify-end",
                            TABLE_ROW_ACTION_CLASS,
                          )}
                        >
                          <Menu>
                            <MenuTrigger asChild>
                              <Button
                                variant="ghost"
                                size="sm"
                                icon
                                aria-label={`Actions for tier ${tier.name}`}
                              >
                                <MoreHorizontal aria-hidden />
                              </Button>
                            </MenuTrigger>
                            <MenuContent align="end">
                              <MenuItem
                                icon={<Pencil />}
                                onSelect={() =>
                                  setEditing({ tier, open: true })
                                }
                              >
                                Edit
                              </MenuItem>
                              <MenuItem
                                icon={<Trash2 />}
                                destructive
                                reason={deleteReason}
                                onSelect={() => {
                                  setDeleteFailure(null);
                                  setDeleting(tier);
                                }}
                              >
                                Delete
                              </MenuItem>
                            </MenuContent>
                          </Menu>
                        </div>
                      </Td>
                    )}
                  </Tr>
                );
              })}
            </TableBody>
          </Table>
          {canEdit && (
            <div className="border-t">
              <RowListAdd
                onClick={() => setEditing({ tier: null, open: true })}
              >
                Create tier
              </RowListAdd>
            </div>
          )}
        </TableCard>
      )}
      {resolved && (
        <RuntimeTierDialog
          open={editing?.open ?? false}
          onOpenChange={(open) =>
            setEditing((current) => current && { ...current, open })
          }
          tier={editing?.tier ?? null}
          tiers={resolved}
          onSave={async (settings) => {
            await save.mutateAsync(settings);
            toast.success(editing?.tier ? "Tier saved" : "Tier created");
            setEditing((current) => current && { ...current, open: false });
          }}
        />
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) closeDelete();
        }}
        title={`Delete tier ${deleting?.name ?? ""}?`}
        description={
          <>
            Agents and templates on this tier must move to another tier first.
            {deleteFailure && (
              <span role="alert" className="mt-2 block text-danger">
                {deleteFailure}
              </span>
            )}
          </>
        }
        isPending={save.isPending}
        onConfirm={() => void confirmDelete()}
        confirmLabel="Delete tier"
      />
    </Section>
  );
}

/** Why a tier can't be deleted, if it can't. */
function tierDeleteRefusal(count: number, isDefault: boolean) {
  if (count === 1) return "Keep at least one tier.";
  if (isDefault) return "Make another tier the default first.";
  return undefined;
}
