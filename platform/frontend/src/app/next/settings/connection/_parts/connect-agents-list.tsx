"use client";

import type { SupportedProvider } from "@archestra/shared";
import {
  INSTALLER_CLIENT_KEY_PROVIDERS,
  type InstallerClientId,
} from "@archestra/shared/connection-setup";
import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { GripVertical } from "lucide-react";
import { useState } from "react";
import { ClientIcon } from "@/app/connection/client-icon";
import type { ConnectClient } from "@/app/connection/clients";
import {
  asInstallerClientId,
  ClientKeys,
  type ClientProviderKeys,
  NO_KEYS_LABEL,
  ownKeysLabel,
  takesProviderKeys,
} from "@/app/settings/connection/_parts/available-agents-list";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { Dialog } from "@/components/kit/dialog";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import {
  ROW_HANDLE_CLASS,
  RowList,
  RowListAdd,
  RowListItem,
} from "@/components/kit/row-list";
import { Tooltip } from "@/components/kit/tooltip";
import type { LlmProviderApiKeyResponse } from "@/components/llm-provider-api-key-form";
import type { ProviderApiKeyMappings } from "@/components/provider-key-mappings-field";
import { useModelProviderCatalog } from "@/lib/integration-overrides";
import { cn } from "@/lib/utils/tailwind";

/**
 * The agents people see on Connect, in order: drag to reorder, × to take one
 * off, "+ Add agent" to put one back. A row with a setup command opens the
 * provider keys its command maps to.
 */
export function ConnectAgentsList({
  clients,
  shownClientIds,
  onShownClientIdsChange,
  onOrderChange,
  clientFutureProviders,
  onClientFutureProvidersChange,
  clientProviderKeys,
  onClientKeysChange,
  providerApiKeys,
  disabled,
}: {
  /** Every client admins can show, in the current order (shown and hidden). */
  clients: ConnectClient[];
  shownClientIds: string[];
  onShownClientIdsChange: (ids: string[]) => void;
  /** Receives the full order: shown clients first, then hidden ones. */
  onOrderChange: (ids: string[]) => void;
  clientFutureProviders: Partial<Record<InstallerClientId, boolean>>;
  onClientFutureProvidersChange: (
    clientId: InstallerClientId,
    value: boolean,
  ) => void;
  clientProviderKeys: ClientProviderKeys;
  onClientKeysChange: (
    clientId: InstallerClientId,
    value: ProviderApiKeyMappings,
  ) => void;
  providerApiKeys: LlmProviderApiKeyResponse[];
  disabled: boolean;
}) {
  const [openId, setOpenId] = useState<InstallerClientId | null>(null);
  const shown = clients.filter((c) => shownClientIds.includes(c.id));
  const hidden = clients.filter((c) => !shownClientIds.includes(c.id));
  const shownIds = shown.map((c) => c.id);
  const hiddenIds = hidden.map((c) => c.id);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const move = (from: number, to: number) => {
    if (disabled || from < 0 || to < 0 || to >= shownIds.length) return;
    if (from === to) return;
    onOrderChange([...arrayMove(shownIds, from, to), ...hiddenIds]);
  };
  const show = (id: string) => {
    if (disabled || shownClientIds.includes(id)) return;
    onShownClientIdsChange([...shownClientIds, id]);
    onOrderChange([...shownIds, id, ...hiddenIds.filter((h) => h !== id)]);
  };
  const remove = (id: string) => {
    if (disabled) return;
    onShownClientIdsChange(shownClientIds.filter((s) => s !== id));
    onOrderChange([...shownIds.filter((s) => s !== id), id, ...hiddenIds]);
  };
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over) return;
    move(
      shownIds.indexOf(String(active.id)),
      shownIds.indexOf(String(over.id)),
    );
  };
  const keysFor = (clientId: InstallerClientId) =>
    providerApiKeys.filter((key) =>
      (
        INSTALLER_CLIENT_KEY_PROVIDERS[clientId] as readonly SupportedProvider[]
      ).includes(key.provider),
    );
  const mappedKeys = (clientId: InstallerClientId) =>
    (clientProviderKeys[clientId] ?? []).flatMap(
      (mapping) =>
        providerApiKeys.find((key) => key.id === mapping.providerApiKeyId) ??
        [],
    );
  const openClient = clients.find((c) => c.id === openId) ?? null;

  return (
    <>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragEnd={onDragEnd}
      >
        <SortableContext
          items={shownIds}
          strategy={verticalListSortingStrategy}
        >
          <RowList
            aria-label="Agents users can connect"
            add={
              hidden.length > 0 &&
              !disabled && (
                <Menu>
                  <MenuTrigger asChild>
                    <RowListAdd>Add agent</RowListAdd>
                  </MenuTrigger>
                  <MenuContent align="start">
                    {hidden.map((client) => (
                      <MenuItem
                        key={client.id}
                        icon={<ClientIcon client={client} size={16} />}
                        onSelect={() => show(client.id)}
                      >
                        {client.label}
                      </MenuItem>
                    ))}
                  </MenuContent>
                </Menu>
              )
            }
          >
            {shown.map((client, index) => {
              const installerId = asInstallerClientId(client.id);
              return (
                <AgentRow
                  key={client.id}
                  client={client}
                  disabled={disabled}
                  keys={
                    installerId ? (
                      <KeysChip
                        clientId={installerId}
                        mapped={mappedKeys(installerId)}
                        includeFutureProviders={
                          clientFutureProviders[installerId] ?? false
                        }
                      />
                    ) : (
                      "Manual setup"
                    )
                  }
                  onOpen={
                    installerId && takesProviderKeys(installerId)
                      ? () => setOpenId(installerId)
                      : undefined
                  }
                  onMove={(direction) => move(index, index + direction)}
                  onRemove={() => remove(client.id)}
                />
              );
            })}
          </RowList>
        </SortableContext>
      </DndContext>
      <Dialog
        open={openClient !== null}
        onOpenChange={(open) => !open && setOpenId(null)}
        title={openClient?.label ?? ""}
        description="The providers people get when they connect this agent. Changes save with the page."
        size="lg"
        footer={
          <Button variant="primary" onClick={() => setOpenId(null)}>
            Done
          </Button>
        }
      >
        {openId && (
          <ClientKeys
            clientId={openId}
            includeFutureProviders={clientFutureProviders[openId] ?? false}
            onIncludeFutureProvidersChange={(value) =>
              onClientFutureProvidersChange(openId, value)
            }
            keys={keysFor(openId)}
            value={clientProviderKeys[openId] ?? []}
            onChange={(value) => onClientKeysChange(openId, value)}
            disabled={disabled}
          />
        )}
      </Dialog>
    </>
  );
}

// === Internal helpers

function AgentRow({
  client,
  disabled,
  keys,
  onOpen,
  onMove,
  onRemove,
}: {
  client: ConnectClient;
  disabled: boolean;
  keys: React.ReactNode;
  /** Agents without a setup command have no keys to open. */
  onOpen?: () => void;
  onMove: (direction: number) => void;
  onRemove: () => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: client.id, disabled });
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
            aria-label={`Reorder ${client.label}`}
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
      icon={<ClientIcon client={client} size={16} />}
      title={client.label}
      onOpen={onOpen}
      trailing={
        typeof keys === "string" ? (
          <span className="text-xs text-muted-foreground">{keys}</span>
        ) : (
          keys
        )
      }
      onRemove={disabled ? undefined : onRemove}
      removeLabel={`Remove ${client.label} from Connect`}
    />
  );
}

/** Whose model keys the agent's setup command uses. */
function KeysChip({
  clientId,
  mapped,
  includeFutureProviders,
}: {
  clientId: InstallerClientId;
  mapped: LlmProviderApiKeyResponse[];
  includeFutureProviders: boolean;
}) {
  const catalog = useModelProviderCatalog();
  if (!takesProviderKeys(clientId))
    return (
      <span className="text-xs text-muted-foreground">{NO_KEYS_LABEL}</span>
    );
  if (includeFutureProviders)
    return <Chip tone="muted">Current and future providers</Chip>;
  if (mapped.length === 0)
    return (
      <span className="text-xs text-muted-foreground">
        {ownKeysLabel(clientId)}
      </span>
    );
  return (
    <Tooltip
      content={
        <ul className="space-y-1">
          {mapped.map((key) => (
            <li key={key.id}>
              {catalog.label(key.provider)}: {key.name}
            </li>
          ))}
        </ul>
      }
    >
      <span>
        <Chip tone="muted">
          {mapped.length === 1
            ? "1 organization key"
            : `${mapped.length} organization keys`}
        </Chip>
      </span>
    </Tooltip>
  );
}
