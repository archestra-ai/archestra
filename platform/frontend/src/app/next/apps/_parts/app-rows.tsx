"use client";

import { AppWindow, MessageSquare, Pin, PinOff } from "lucide-react";
import { Button, PlainButton } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { Spinner } from "@/components/kit/skeleton";
import {
  TABLE_ROW_ACTION_CLASS,
  TableRowSelect,
  Td,
  Tr,
} from "@/components/kit/table";
import { Tile, TileGrid } from "@/components/kit/tile";
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
import { LabelTags } from "@/components/label-tags";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import type { AppAccessContext } from "@/lib/apps/use-app-access";
import { getAppRowKey } from "@/lib/hooks/use-open-app";
import {
  type AppActionHandlers,
  type AppListItem,
  AppMenu,
  standaloneUrl,
} from "./app-actions";

/**
 * Columns leave as the card narrows, so the name keeps 240px: the kind
 * goes first.
 */
export const COLUMN = {
  kind: "w-[144px] hidden @lg:table-cell",
  actions: "w-[88px] pr-4",
};

/** What a row or tile shares with the page. */
export type AppRowContext = {
  access: AppAccessContext;
  encryptedChat: boolean;
  handlers: AppActionHandlers;
  /** The app being opened in a new chat, by `getAppRowKey`. */
  openingKey: string | null;
  onOpen: (app: AppListItem) => void;
  onTogglePin: (app: AppListItem) => void;
};

/**
 * One app in the table. A click on the row (or its name) opens it in a new
 * chat; its ⋯ menu holds the rest.
 */
export function AppTableRow({
  app,
  context,
  checked,
  anySelected,
  selectReason,
  onShift,
  onCheck,
}: {
  app: AppListItem;
  context: AppRowContext;
  checked: boolean;
  anySelected: boolean;
  /** Why the row can't be selected; undefined when it can. */
  selectReason: string | undefined;
  onShift: (held: boolean) => void;
  onCheck: (on: boolean) => void;
}) {
  const opening = context.openingKey === getAppRowKey(app);
  return (
    <Tr
      selected={checked}
      className="cursor-pointer"
      onClick={(event) => {
        if (opensRow(event)) context.onOpen(app);
      }}
    >
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="contents"
            onPointerDownCapture={(event) => onShift(event.shiftKey)}
            onKeyDownCapture={(event) => onShift(event.shiftKey)}
          >
            <TableRowSelect
              icon={<AppIcon app={app} />}
              label={`Select ${app.name}`}
              checked={checked}
              anySelected={anySelected}
              onCheckedChange={selectReason ? undefined : onCheck}
              disabledReason={selectReason}
            />
          </span>
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <PlainButton
                aria-label={`Open ${app.name} in new chat`}
                className="min-w-0 rounded-sm text-left font-medium text-strong underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50"
                onClick={() => context.onOpen(app)}
              >
                <Truncate>{app.name}</Truncate>
              </PlainButton>
              <AppStatusChips app={app} />
              {opening && <Spinner label="Opening" />}
              <LabelTags labels={app.labels} />
            </div>
            {app.description && (
              <Truncate className="text-xs text-muted-foreground">
                {app.description}
              </Truncate>
            )}
          </div>
        </div>
      </Td>
      <Td className={COLUMN.kind}>
        <span className="whitespace-nowrap text-muted-foreground">
          {app.source === "owned" ? "App" : "MCP server app"}
        </span>
      </Td>
      <Td actions className={COLUMN.actions}>
        <div className="flex items-center justify-end gap-1">
          <span className={TABLE_ROW_ACTION_CLASS}>
            <Button
              type="button"
              variant="ghost"
              icon
              aria-label={`Pin ${app.name}`}
              aria-pressed={false}
              onClick={() => context.onTogglePin(app)}
            >
              <Pin />
            </Button>
          </span>
          <span className={TABLE_ROW_ACTION_CLASS}>
            <AppMenu
              app={app}
              access={context.access}
              encryptedChat={context.encryptedChat}
              handlers={context.handlers}
            />
          </span>
        </div>
      </Td>
    </Tr>
  );
}

/**
 * The apps the reader pinned, newest pin first. The name leads to the app's
 * standalone page; Open starts a new chat with it, as a row click does.
 */
export function PinnedAppTiles({
  apps,
  context,
}: {
  apps: AppListItem[];
  context: AppRowContext;
}) {
  if (apps.length === 0) return null;
  return (
    <TileGrid aria-label="Pinned">
      {apps.map((app) => {
        const opening = context.openingKey === getAppRowKey(app);
        return (
          <Tile
            key={getAppRowKey(app)}
            icon={<AppIcon app={app} />}
            title={app.name}
            href={tileHref(app)}
            description={app.description}
            chips={<AppStatusChips app={app} withKind />}
            actions={
              <>
                <Button
                  type="button"
                  size="sm"
                  aria-disabled={!!context.openingKey || undefined}
                  aria-label={`Open ${app.name} in new chat`}
                  onClick={() => {
                    if (!context.openingKey) context.onOpen(app);
                  }}
                >
                  {opening ? <Spinner /> : <MessageSquare />}
                  <span>Open</span>
                </Button>
                <Tooltip content="Unpin">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    icon
                    aria-label={`Unpin ${app.name}`}
                    onClick={() => context.onTogglePin(app)}
                  >
                    <PinOff />
                  </Button>
                </Tooltip>
              </>
            }
            menu={
              <AppMenu
                app={app}
                access={context.access}
                encryptedChat={context.encryptedChat}
                handlers={context.handlers}
              />
            }
          />
        );
      })}
    </TileGrid>
  );
}

// ===

/**
 * The app's own icon, or its MCP server's; without one, a window for an app
 * built here and a server for one an MCP server provides.
 */
function AppIcon({ app }: { app: AppListItem }) {
  return (
    <McpCatalogIcon
      icon={app.iconUrl ?? app.icon}
      size={16}
      fallback={app.source === "owned" ? AppWindow : undefined}
    />
  );
}

/**
 * What sets the app apart, beside its name: switched off, locked, someone
 * else's personal app (seen through admin access), and on a tile, which
 * kind it is (the table has a column for that).
 */
function AppStatusChips({
  app,
  withKind = false,
}: {
  app: AppListItem;
  withKind?: boolean;
}) {
  if (app.source === "external") {
    return withKind ? <Chip>MCP server app</Chip> : null;
  }
  const foreignPersonal =
    app.scope === "personal" && app.viewerRole === "admin";
  return (
    <>
      {!app.enabled && (
        <Chip dot="hollow" className="shrink-0">
          Disabled
        </Chip>
      )}
      {app.locked && <Chip className="shrink-0">Locked</Chip>}
      {foreignPersonal && (
        <Chip className="shrink-0">
          {app.authorName ? `Owned by ${app.authorName}` : "Another user's"}
        </Chip>
      )}
    </>
  );
}

/** A tool that needs inputs has no standalone page: its server's page. */
function tileHref(app: AppListItem): string {
  return (
    standaloneUrl(app) ??
    (app.source === "external" ? `/mcp/registry/${app.catalogId}` : "")
  );
}

/**
 * A click on the row opens it, unless it came from a control inside the
 * row, a modifier asks for something else, or text is being selected.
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
