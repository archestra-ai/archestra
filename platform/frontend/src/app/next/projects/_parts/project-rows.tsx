"use client";

import type { archestraApiTypes } from "@archestra/shared";
import {
  ArchiveRestore,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  Trash2,
} from "lucide-react";
import { AgentIcon } from "@/components/agent-icon";
import { openRowOnPlainClick } from "@/components/agent-pages/row-click-shield";
import { Button } from "@/components/kit/button";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import {
  TABLE_ROW_ACTION_CLASS,
  TableRowSelect,
  Td,
  Tr,
} from "@/components/kit/table";
import { Truncate } from "@/components/kit/truncate";
import { LabelTags } from "@/components/label-tags";
import Link from "@/components/link";
import { PERMANENT_DELETE_LABEL } from "@/components/permanent-delete";
import { useRouter } from "@/lib/navigation";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";

export type ProjectListItem =
  archestraApiTypes.GetProjectsResponses["200"]["data"][number];

/** What a project's buttons and menu do; the page owns the dialogs. */
export type ProjectHandlers = {
  onTogglePin: (project: ProjectListItem) => void;
  onEdit: (project: ProjectListItem) => void;
  onDelete: (project: ProjectListItem) => void;
};

/**
 * Why the reader can't change a project, if they can't: managed as code, or
 * not theirs. Undefined when they can.
 */
export type ProjectReasons = { change: string | undefined };

/**
 * Columns leave as the card narrows, least useful first, so the name keeps
 * 240px: Created, then Chats.
 */
export const COLUMN = {
  chats: "w-[96px] hidden @lg:table-cell",
  created: "w-[128px] hidden @2xl:table-cell",
  deleted: "w-[144px] hidden @[28rem]:table-cell",
};

export function projectHref(project: { id: string }) {
  return `/projects/${project.id}`;
}

export function newChatHref(project: { id: string }) {
  return `/chat?project=${encodeURIComponent(project.id)}`;
}

/** "3 chats". */
export function chatCount(project: ProjectListItem) {
  return `${project.conversationCount} ${
    project.conversationCount === 1 ? "chat" : "chats"
  }`;
}

/**
 * A project the reader sees through oversight of every project, not as its
 * owner or someone it is shared with, says whose it is.
 */
export function ownerLine(project: ProjectListItem): string | null {
  if (project.viewerRole !== "admin") return null;
  return project.ownerName ? `Owned by ${project.ownerName}` : "Other user";
}

/** Pin (on hover, unless pinned) and the menu. */
export function ProjectTableRow({
  project,
  reasons,
  handlers,
  checked,
  anySelected,
  selectable,
  onShift,
  onCheck,
}: {
  project: ProjectListItem;
  reasons: ProjectReasons;
  handlers: ProjectHandlers;
  checked: boolean;
  anySelected: boolean;
  selectable: boolean;
  onShift: (held: boolean) => void;
  onCheck: (on: boolean) => void;
}) {
  const router = useRouter();
  const href = projectHref(project);
  const secondLine = [ownerLine(project), project.description]
    .filter(Boolean)
    .join(", ");
  // Someone seeing it through oversight has no pin of their own on it.
  const canPin = project.viewerRole !== "admin";
  return (
    <Tr
      selected={checked}
      className="cursor-pointer"
      onClick={(event) => {
        if (
          (event.target as HTMLElement).closest(
            "a,button,input,[role=checkbox],[role=menuitem],[role=dialog]",
          )
        )
          return;
        openRowOnPlainClick(event, () => router.push(href));
      }}
    >
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <span
            onPointerDownCapture={(event) => onShift(event.shiftKey)}
            onKeyDownCapture={(event) => onShift(event.shiftKey)}
          >
            <TableRowSelect
              icon={
                <AgentIcon
                  icon={project.icon}
                  fallbackType="project"
                  size={16}
                />
              }
              label={`Select ${project.name}`}
              checked={checked}
              anySelected={anySelected}
              onCheckedChange={selectable ? onCheck : undefined}
              disabledReason={reasons.change}
            />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <Link
                href={href}
                className="min-w-0 font-medium text-strong underline-offset-4 hover:underline"
              >
                <Truncate>{project.name}</Truncate>
              </Link>
              <LabelTags labels={project.labels} />
            </div>
            {secondLine && (
              <Truncate className="text-xs text-muted-foreground">
                {secondLine}
              </Truncate>
            )}
          </div>
        </div>
      </Td>
      <Td className={cn("text-muted-foreground tabular-nums", COLUMN.chats)}>
        {project.conversationCount}
      </Td>
      <Td className={cn("text-muted-foreground", COLUMN.created)}>
        <span className="block truncate whitespace-nowrap">
          {formatRelativeTimeFromNow(project.createdAt, { strict: true })}
        </span>
      </Td>
      <Td actions className="pr-4">
        <div
          className={cn(
            "flex items-center justify-end gap-1",
            TABLE_ROW_ACTION_CLASS,
          )}
        >
          {canPin && (
            <Button
              type="button"
              variant="ghost"
              icon
              aria-label={`Pin ${project.name}`}
              onClick={() => handlers.onTogglePin(project)}
            >
              <Pin />
            </Button>
          )}
          <ProjectMenu
            project={project}
            reasons={reasons}
            handlers={handlers}
          />
        </div>
      </Td>
    </Tr>
  );
}

/**
 * New chat, Edit details and Delete. A refused item stays listed with its
 * reason.
 */
export function ProjectMenu({
  project,
  reasons,
  handlers,
}: {
  project: ProjectListItem;
  reasons: ProjectReasons;
  handlers: ProjectHandlers;
}) {
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          icon
          aria-label={`More actions for ${project.name}`}
        >
          <MoreHorizontal />
        </Button>
      </MenuTrigger>
      <MenuContent align="end" className="w-64">
        <MenuItem icon={<MessageSquare />} asChild>
          <Link href={newChatHref(project)}>New chat</Link>
        </MenuItem>
        <MenuItem
          icon={<Pencil />}
          reason={reasons.change}
          onSelect={() => handlers.onEdit(project)}
        >
          Edit details
        </MenuItem>
        <MenuSeparator />
        <MenuItem
          destructive
          icon={<Trash2 />}
          reason={reasons.change}
          onSelect={() => handlers.onDelete(project)}
        >
          Delete
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

/**
 * A row of the trash: it has no page to open, only Restore and Delete
 * permanently.
 */
export function DeletedProjectRow({
  project,
  restoreReason,
  permanentDeleteReason,
  onRestore,
  onPermanentlyDelete,
}: {
  project: ProjectListItem;
  restoreReason: string | undefined;
  permanentDeleteReason: string | undefined;
  onRestore: () => void;
  onPermanentlyDelete: () => void;
}) {
  const secondLine = [
    project.ownerName ? `Owned by ${project.ownerName}` : null,
    project.description,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <Tr>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={
              <AgentIcon icon={project.icon} fallbackType="project" size={16} />
            }
            label={project.name}
            checked={false}
            anySelected={false}
          />
          <div className="min-w-0 flex-1">
            <Truncate className="font-medium text-strong">
              {project.name}
            </Truncate>
            {secondLine && (
              <Truncate className="text-xs text-muted-foreground">
                {secondLine}
              </Truncate>
            )}
          </div>
        </div>
      </Td>
      <Td className={cn("text-muted-foreground", COLUMN.deleted)}>
        {formatRelativeTimeFromNow(project.deletedAt, { strict: true })}
      </Td>
      <Td actions className="pr-4">
        <div
          className={cn(
            "flex items-center justify-end gap-1",
            TABLE_ROW_ACTION_CLASS,
          )}
        >
          {!restoreReason && (
            <Button
              type="button"
              variant="ghost"
              icon
              aria-label={`Restore ${project.name}`}
              onClick={onRestore}
            >
              <ArchiveRestore />
            </Button>
          )}
          <Menu>
            <MenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                icon
                aria-label={`More actions for ${project.name}`}
              >
                <MoreHorizontal />
              </Button>
            </MenuTrigger>
            <MenuContent align="end" className="w-64">
              <MenuItem
                icon={<ArchiveRestore />}
                reason={restoreReason}
                onSelect={onRestore}
              >
                Restore
              </MenuItem>
              <MenuItem
                destructive
                icon={<Trash2 />}
                reason={permanentDeleteReason}
                onSelect={onPermanentlyDelete}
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
