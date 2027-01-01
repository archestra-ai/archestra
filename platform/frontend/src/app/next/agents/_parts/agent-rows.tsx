"use client";

import type { archestraApiTypes } from "@archestra/shared";
import {
  Copy,
  Download,
  History,
  MessageSquare,
  MoreHorizontal,
  Pin,
  PinOff,
  Plug,
  RotateCcw,
  Star,
  StarOff,
  TerminalSquare,
  Trash2,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import type { MyListView } from "@/app/next/_parts/my-list";
import {
  MyListActions,
  MyListChip,
  MyListMenuItem,
  type MyListRowItem,
} from "@/app/next/_parts/my-list-row";
import { AgentIcon } from "@/components/agent-icon";
import {
  agentAction,
  getAgentActionModel,
} from "@/components/agent-pages/agent-actions-model";
import { AgentProviderIndicator } from "@/components/agent-provider-indicator";
import { AgentScheduleIndicator } from "@/components/agent-schedules-indicator";
import { DefaultAgentTag } from "@/components/default-agent-tag";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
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
import { Tooltip } from "@/components/kit/tooltip";
import { LabelTags } from "@/components/label-tags";
import Link from "@/components/link";
import { a2aRemoteAgentDetailHref } from "@/lib/a2a-remote-agent-route";
import { describeAgentOwner } from "@/lib/agent-owner-label";
import { useFeature } from "@/lib/config/config.query";
import { useAgentRunBlock } from "@/lib/hooks/use-agent-run-block";
import { useRouter } from "@/lib/navigation";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import type { AgentActionReasons } from "./agent-action-reasons";
import { agentHref } from "./agent-links";
import { runtimeLabel } from "./runtime-label";

export type AgentListRow =
  archestraApiTypes.GetAgentCatalogResponses["200"]["data"][number];
export type AgentRowData = Extract<AgentListRow, { type: "agent" }>["value"];
export type ExternalRowData = Extract<
  AgentListRow,
  { type: "external" }
>["value"];

/**
 * Columns leave as the table's card narrows, least useful first, so the
 * table never scrolls sideways and Name keeps at least 240px. Beside the
 * registry's wide actions, Subagents waits for a card wider than the page's.
 */
export const COLUMN = {
  tools: "hidden @lg:table-cell",
  subagents: (view: MyListView) =>
    view === "all" ? "hidden @4xl:table-cell" : "hidden @xl:table-cell",
  lastUsed: "hidden @2xl:table-cell",
  provider: "hidden @[46rem]:table-cell",
  environment: "hidden @4xl:table-cell",
};

/** What a row's menu does; the page owns the dialogs behind them. */
export type AgentRowHandlers = {
  onTogglePin: (agent: AgentRowData) => void;
  onClone: (agent: AgentRowData) => void;
  onExport: (agent: AgentRowData) => void;
  onHistory: (agent: AgentRowData, canModify: boolean) => void;
  onDelete: (agent: AgentRowData) => void;
  onRestore: (agent: AgentRowData) => void;
  onPermanentDelete: (agent: AgentRowData) => void;
};

/** The reader's own default, offered on their personal chat agents. */
export type PersonalDefault = {
  isDefault: boolean;
  onToggle: (makeDefault: boolean) => void;
};

/**
 * A click on the row opens it, unless it came from a control inside the
 * row, a modifier asks for a new tab, or text is being selected.
 */
function opensRow(event: React.MouseEvent) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return false;
  const target = event.target as HTMLElement | null;
  if (target?.closest("a,button,input,label,[role=menuitem],[role=checkbox]"))
    return false;
  const selection = window.getSelection();
  return !selection || selection.isCollapsed;
}

export function AgentTableRow({
  agent,
  reasons,
  currentUserId,
  checked,
  anySelected,
  selectable,
  selectReason,
  onCheck,
  defaultBadge,
  personalDefault,
  environmentLabel,
  showEnvironment,
  handlers,
  permanentDeleteReason,
  listView,
}: {
  agent: AgentRowData;
  reasons: AgentActionReasons;
  currentUserId: string | undefined;
  checked: boolean;
  anySelected: boolean;
  selectable: boolean;
  selectReason?: string;
  onCheck: (on: boolean) => void;
  defaultBadge: "me" | "org" | null;
  personalDefault?: PersonalDefault;
  environmentLabel: string | null;
  showEnvironment: boolean;
  handlers: AgentRowHandlers;
  permanentDeleteReason?: string;
  listView: MyListView;
}) {
  const router = useRouter();
  const deleted = !!agent.deletedAt;
  // A deleted agent has no page: `GET /api/agents/:id` leaves it out.
  const href = deleted ? undefined : agentHref(agent.id);
  const owner = describeAgentOwner(
    {
      scope: agent.scope,
      ownerId: agent.authorId,
      ownerEmail: agent.authorEmail ?? null,
    },
    currentUserId,
  );
  const ownerLine =
    owner.kind === "self"
      ? "Yours"
      : owner.kind === "user"
        ? `Owned by ${owner.email}`
        : owner.kind === "deleted"
          ? "Owner unavailable"
          : null;
  const secondLine = [agent.builtIn ? "Built-in" : ownerLine, agent.description]
    .filter(Boolean)
    .join(", ");
  const runtime = runtimeLabel(agent.runtime);
  return (
    <Tr
      selected={checked}
      className={cn(href && "cursor-pointer")}
      onClick={(event) => {
        if (href && opensRow(event)) router.push(href);
      }}
    >
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={<AgentIcon icon={agent.icon} size={16} />}
            label={`Select ${agent.name}`}
            checked={checked}
            anySelected={anySelected}
            onCheckedChange={selectable ? onCheck : undefined}
            disabledReason={selectReason}
          />
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              {href ? (
                <Link
                  href={href}
                  title={agent.name}
                  className="truncate font-medium text-strong underline-offset-4 hover:underline"
                >
                  {agent.name}
                </Link>
              ) : (
                <span
                  title={agent.name}
                  className="truncate font-medium text-strong"
                >
                  {agent.name}
                </span>
              )}
              {!deleted && (
                <MyListChip item={agentListItem(agent)} view={listView} />
              )}
              {runtime && (
                <Chip className="hidden shrink-0 @md:inline-flex">
                  {runtime}
                </Chip>
              )}
              {defaultBadge && <DefaultAgentTag source={defaultBadge} />}
              {!deleted && (
                <AgentScheduleIndicator
                  agentId={agent.id}
                  agentName={agent.name}
                />
              )}
              <LabelTags labels={agent.labels} />
            </div>
            {secondLine && (
              <div
                title={secondLine}
                className="truncate text-xs text-muted-foreground"
              >
                {secondLine}
              </div>
            )}
          </div>
        </div>
      </Td>
      <Td className={COLUMN.tools}>
        <span className="text-muted-foreground tabular-nums">
          {agent.accessAllTools ? "All" : agent.toolsCount}
        </span>
      </Td>
      <Td className={COLUMN.subagents(listView)}>
        <span className="text-muted-foreground tabular-nums">
          {agent.accessAllSubagents ? "All" : agent.subagentsCount}
        </span>
      </Td>
      <Td className={COLUMN.lastUsed}>
        <span className="block truncate whitespace-nowrap text-muted-foreground">
          {formatRelativeTimeFromNow(agent.lastUsedAt ?? null, {
            neverLabel: "Never",
          })}
        </span>
      </Td>
      <Td className={COLUMN.provider}>
        <AgentProviderIndicator
          usesOrganizationDefault={
            !agent.resolvedLlmPersonalSubscription &&
            !agent.llmApiKeyId &&
            !agent.modelId
          }
          personalSubscription={agent.resolvedLlmPersonalSubscription === true}
          provider={agent.resolvedLlmProvider}
          keyName={agent.resolvedLlmProviderKeyName}
          modelName={agent.resolvedLlmModelName}
        />
      </Td>
      {showEnvironment && (
        <Td className={COLUMN.environment}>
          <span
            title={environmentLabel ?? undefined}
            className="block truncate whitespace-nowrap text-muted-foreground"
          >
            {environmentLabel}
          </span>
        </Td>
      )}
      <Td actions className="pr-4">
        <div className="flex justify-end">
          {deleted ? (
            <DeletedRowActions
              agent={agent}
              reasons={reasons}
              handlers={handlers}
              permanentDeleteReason={permanentDeleteReason}
            />
          ) : (
            <MyListActions item={agentListItem(agent)} view={listView}>
              <LiveRowActions
                agent={agent}
                reasons={reasons}
                handlers={handlers}
                personalDefault={personalDefault}
              />
            </MyListActions>
          )}
        </div>
      </Td>
    </Tr>
  );
}

/** Pin, Chat (or Start run) and the menu, shown on hover. */
function LiveRowActions({
  agent,
  reasons,
  handlers,
  personalDefault,
}: {
  agent: AgentRowData;
  reasons: AgentActionReasons;
  handlers: AgentRowHandlers;
  personalDefault?: PersonalDefault;
}) {
  const pinned = !!agent.pinnedAt;
  return (
    <div className="flex items-center gap-1">
      <span className={cn(!pinned && TABLE_ROW_ACTION_CLASS)}>
        <Tooltip content={pinned ? "Unpin" : "Pin to the top"}>
          <Button
            type="button"
            variant="ghost"
            icon
            aria-label={pinned ? `Unpin ${agent.name}` : `Pin ${agent.name}`}
            aria-pressed={pinned}
            onClick={() => handlers.onTogglePin(agent)}
          >
            {pinned ? <PinOff /> : <Pin />}
          </Button>
        </Tooltip>
      </span>
      <span className={cn("flex items-center gap-1", TABLE_ROW_ACTION_CLASS)}>
        <AgentMenu
          agent={agent}
          reasons={reasons}
          handlers={handlers}
          personalDefault={personalDefault}
          withChat
        />
      </span>
    </div>
  );
}

function DeletedRowActions({
  agent,
  reasons,
  handlers,
  permanentDeleteReason,
}: {
  agent: AgentRowData;
  reasons: AgentActionReasons;
  handlers: AgentRowHandlers;
  permanentDeleteReason?: string;
}) {
  return (
    <div className={cn("flex items-center gap-1", TABLE_ROW_ACTION_CLASS)}>
      <Tooltip content={reasons.restore}>
        <Button
          type="button"
          variant="ghost"
          aria-disabled={!!reasons.restore || undefined}
          onClick={() => {
            if (!reasons.restore) handlers.onRestore(agent);
          }}
        >
          <RotateCcw aria-hidden />
          <span>Restore</span>
        </Button>
      </Tooltip>
      <Menu>
        <MenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            icon
            aria-label={`More actions for ${agent.name}`}
          >
            <MoreHorizontal />
          </Button>
        </MenuTrigger>
        <MenuContent align="end">
          <MenuItem
            destructive
            icon={<Trash2 />}
            reason={permanentDeleteReason}
            onSelect={() => handlers.onPermanentDelete(agent)}
          >
            Delete permanently
          </MenuItem>
        </MenuContent>
      </Menu>
    </div>
  );
}

/**
 * The agent's actions: Chat or Start run as a button (`withChat`), then a
 * menu with Connect, the reader's default, Clone, Export, Version history
 * and Delete. Refused items stay with their reason. A run the reader can't
 * start says why instead of opening; that check runs once the pointer or
 * keyboard reaches the actions.
 */
export function AgentMenu({
  agent,
  reasons,
  handlers,
  personalDefault,
  withChat = false,
  chatInMenu = false,
}: {
  agent: AgentRowData;
  reasons: AgentActionReasons;
  handlers: AgentRowHandlers;
  personalDefault?: PersonalDefault;
  withChat?: boolean;
  /** Puts Chat or Start run first in the menu (pinned tiles). */
  chatInMenu?: boolean;
}) {
  const runtimeEnabled = useFeature("agentRuntime") === true;
  const model = getAgentActionModel({
    kind: "agent",
    agent,
    agentRuntimeEnabled: runtimeEnabled,
  });
  const chat = agentAction(model, "chat");
  const connect = agentAction(model, "connect");
  const [reached, setReached] = useState(false);
  const reach = () => setReached(true);
  const runBlock = useAgentRunBlock(
    agent.id,
    reached && chat.visible && chat.startsRun === true,
  );
  const chatIcon = chat.startsRun ? <TerminalSquare /> : <MessageSquare />;
  const chatButton: ReactNode =
    withChat && chat.visible && chat.href ? (
      runBlock ? (
        <Tooltip content={runBlock}>
          <Button
            type="button"
            variant="ghost"
            icon
            aria-disabled
            aria-label={`${chat.label}: ${runBlock}`}
          >
            {chatIcon}
          </Button>
        </Tooltip>
      ) : (
        <Tooltip content={chat.label}>
          <Button variant="ghost" icon asChild>
            <Link
              href={chat.href}
              aria-label={`${chat.label} with ${agent.name}`}
            >
              {chatIcon}
            </Link>
          </Button>
        </Tooltip>
      )
    ) : null;
  return (
    <span className="contents" onPointerOver={reach} onFocusCapture={reach}>
      {chatButton}
      <Menu>
        <MenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            icon
            aria-label={`More actions for ${agent.name}`}
          >
            <MoreHorizontal />
          </Button>
        </MenuTrigger>
        <MenuContent align="end" className="w-64">
          {chatInMenu && chat.visible && chat.href && (
            <>
              {runBlock ? (
                <MenuItem icon={chatIcon} reason={runBlock}>
                  {chat.label}
                </MenuItem>
              ) : (
                <MenuItem icon={chatIcon} asChild>
                  <Link href={chat.href}>{chat.label}</Link>
                </MenuItem>
              )}
              <MenuSeparator />
            </>
          )}
          <MyListMenuItem item={agentListItem(agent)} />
          {connect.visible &&
            (reasons.history ? (
              <MenuItem icon={<Plug />} reason={reasons.history}>
                Connect over A2A
              </MenuItem>
            ) : (
              <MenuItem icon={<Plug />} asChild>
                {/* The agent's page opens its A2A details from this. */}
                <Link href={`${agentHref(agent.id)}?section=connect`}>
                  Connect over A2A
                </Link>
              </MenuItem>
            ))}
          {personalDefault &&
            (personalDefault.isDefault ? (
              <MenuItem
                icon={<StarOff />}
                description="New chats go back to the organization default."
                onSelect={() => personalDefault.onToggle(false)}
              >
                Unset default
              </MenuItem>
            ) : (
              <MenuItem
                icon={<Star />}
                description="Your new chats start on this agent."
                onSelect={() => personalDefault.onToggle(true)}
              >
                Set as default
              </MenuItem>
            ))}
          <MenuItem
            icon={<Copy />}
            reason={reasons.clone}
            onSelect={() => handlers.onClone(agent)}
          >
            Clone
          </MenuItem>
          <MenuItem
            icon={<Download />}
            reason={reasons.export}
            onSelect={() => handlers.onExport(agent)}
          >
            Export
          </MenuItem>
          <MenuItem
            icon={<History />}
            reason={reasons.history}
            onSelect={() => handlers.onHistory(agent, reasons.canModify)}
          >
            Version history
          </MenuItem>
          <MenuSeparator />
          <MenuItem
            destructive
            icon={<Trash2 />}
            reason={reasons.delete}
            onSelect={() => handlers.onDelete(agent)}
          >
            Delete
          </MenuItem>
        </MenuContent>
      </Menu>
    </span>
  );
}

/** An external A2A agent: its page and actions are the old ones. */
export function ExternalTableRow({
  agent,
  checked,
  anySelected,
  selectable,
  onCheck,
  canDelete,
  onDelete,
  showEnvironment,
  listView,
}: {
  agent: ExternalRowData;
  checked: boolean;
  anySelected: boolean;
  selectable: boolean;
  onCheck: (on: boolean) => void;
  canDelete: boolean;
  onDelete: () => void;
  showEnvironment: boolean;
  listView: MyListView;
}) {
  const router = useRouter();
  const listItem: MyListRowItem = {
    resource: "externalAgent",
    id: agent.id,
    name: agent.name,
    authorId: agent.authorId,
  };
  const href = a2aRemoteAgentDetailHref(agent.id);
  return (
    <Tr
      selected={checked}
      className="cursor-pointer"
      onClick={(event) => {
        if (opensRow(event)) router.push(href);
      }}
    >
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={<AgentIcon size={16} />}
            label={`Select ${agent.name}`}
            checked={checked}
            anySelected={anySelected}
            onCheckedChange={selectable ? onCheck : undefined}
            disabledReason="Requires permission to delete external A2A agents"
          />
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <Link
                href={href}
                title={agent.name}
                className="truncate font-medium text-strong underline-offset-4 hover:underline"
              >
                {agent.name}
              </Link>
              <MyListChip item={listItem} view={listView} />
              <Chip className="shrink-0">A2A</Chip>
            </div>
            <div className="truncate text-xs text-muted-foreground">
              {agent.description || "External A2A agent"}
            </div>
          </div>
        </div>
      </Td>
      <Td className={COLUMN.tools} />
      <Td className={COLUMN.subagents(listView)} />
      <Td className={COLUMN.lastUsed}>
        <span className="block truncate whitespace-nowrap text-muted-foreground">
          {formatRelativeTimeFromNow(agent.lastUsedAt ?? null, {
            neverLabel: "Never",
          })}
        </span>
      </Td>
      <Td className={COLUMN.provider} />
      {showEnvironment && <Td className={COLUMN.environment} />}
      <Td actions className="pr-4">
        <div className="flex justify-end">
          <MyListActions item={listItem} view={listView}>
            <span className={TABLE_ROW_ACTION_CLASS}>
              <Menu>
                <MenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    icon
                    aria-label={`More actions for ${agent.name}`}
                  >
                    <MoreHorizontal />
                  </Button>
                </MenuTrigger>
                <MenuContent align="end">
                  <MyListMenuItem item={listItem} />
                  <MenuItem asChild>
                    <Link href={href}>Open</Link>
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem
                    destructive
                    icon={<Trash2 />}
                    reason={
                      canDelete
                        ? undefined
                        : "Requires permission to delete external A2A agents"
                    }
                    onSelect={onDelete}
                  >
                    Remove
                  </MenuItem>
                </MenuContent>
              </Menu>
            </span>
          </MyListActions>
        </div>
      </Td>
    </Tr>
  );
}

/** An agent's row, as the reader's own list knows it. */
function agentListItem(agent: AgentRowData): MyListRowItem {
  return {
    resource: "agent",
    id: agent.id,
    name: agent.name,
    authorId: agent.authorId,
  };
}
