"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { ConnectorTypeIcon } from "@/app/knowledge/knowledge-bases/_parts/connector-icons";
import { Button } from "@/components/kit/button";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import Link from "@/components/link";
import { cn } from "@/lib/utils/tailwind";
import { connectorHref } from "../../_parts/knowledge-links";
import { connectorState } from "../../_parts/sync-status";

type KnowledgeBaseItem =
  archestraApiTypes.GetKnowledgeBasesResponses["200"]["data"][number];
type ConnectorItem =
  archestraApiTypes.GetConnectorsResponses["200"]["data"][number];

/**
 * One connector on its knowledge base's row: its state as a dot, its logo
 * and name linking to its page, and a menu to edit it or take it off this
 * knowledge base. `detail` (the full record, for the state) is absent until
 * it loads; the dot waits for it rather than guessing.
 */
export function KnowledgeBaseConnectorChip({
  connector,
  detail,
  lockedReason,
  onEdit,
  onRemove,
}: {
  connector: KnowledgeBaseItem["connectors"][number];
  detail: ConnectorItem | undefined;
  /** Why this knowledge base's connectors can't be changed here. */
  lockedReason?: string;
  onEdit: (connector: ConnectorItem) => void;
  onRemove: () => void;
}) {
  const state = detail
    ? connectorState({
        enabled: detail.enabled,
        lastSyncStatus: detail.lastSyncStatus,
      })
    : null;
  return (
    <span className="inline-flex h-6 max-w-full min-w-0 items-center rounded-md border bg-card text-xs">
      <Link
        href={connectorHref(connector.id, { fromKnowledgeBases: true })}
        className="relative z-10 inline-flex h-full max-w-[200px] min-w-0 items-center gap-1 rounded-l-md pr-1 pl-2 transition-colors hover:bg-muted"
      >
        {state && (
          <span
            role="img"
            aria-label={state.label}
            className={cn("size-1.5 shrink-0 rounded-full", DOT[state.tone])}
          />
        )}
        <ConnectorTypeIcon
          type={connector.connectorType}
          className="size-3.5 shrink-0"
        />
        <span className="min-w-0 truncate">{connector.name}</span>
      </Link>
      <Menu>
        <MenuTrigger asChild>
          <Button
            variant="ghost"
            icon
            size="sm"
            type="button"
            aria-label={`Actions for ${connector.name}`}
            className="relative z-10 h-full w-6 rounded-l-none border-l text-muted-foreground"
          >
            <MoreHorizontal className="size-3.5" />
          </Button>
        </MenuTrigger>
        <MenuContent align="start">
          <MenuItem
            icon={<Pencil />}
            reason={detail ? undefined : "Loading…"}
            onSelect={() => detail && onEdit(detail)}
          >
            Edit connector
          </MenuItem>
          <MenuItem
            destructive
            icon={<Trash2 />}
            reason={lockedReason}
            onSelect={onRemove}
          >
            Remove from knowledge base
          </MenuItem>
        </MenuContent>
      </Menu>
    </span>
  );
}

const DOT = {
  neutral: "border border-muted-foreground",
  success: "bg-success",
  warning: "bg-warning-icon",
  info: "bg-info",
  destructive: "bg-destructive",
} as const;
