"use client";

import type { archestraApiTypes } from "@archestra/shared";
import {
  History,
  MoreHorizontal,
  Server,
  Settings,
  SquareArrowOutUpRight,
  Trash2,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { externalAppRunUrl } from "@/app/apps/_parts/use-app-row-actions";
import { EncryptedChatIcon } from "@/components/chat/encrypted-chat-icon";
import { Button } from "@/components/kit/button";
import { ConfirmDialog } from "@/components/kit/dialog";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import Link from "@/components/link";
import { AppSettingsDialog } from "@/components/mcp-app/app-settings-dialog";
import { AppVersionHistoryDialog } from "@/components/mcp-app/app-version-history-dialog";
import { useDeleteApp } from "@/lib/app.query";
import { appRunUrl } from "@/lib/apps/app-run-url";
import {
  type AppAccessContext,
  appActionDisabledReason,
  computeAppAccess,
} from "@/lib/apps/use-app-access";
import { useDialogUrlParam } from "@/lib/hooks/use-dialog-url-param";
import { useSearchParams } from "@/lib/navigation";

export type AppListItem =
  archestraApiTypes.GetAppsResponses["200"]["data"][number];
export type OwnedApp = Extract<AppListItem, { source: "owned" }>;

/** What an app's menu does; the page owns the dialogs behind it. */
export type AppActionHandlers = {
  onOpenEncrypted: (app: AppListItem) => void;
  onSettings: (app: OwnedApp) => void;
  onHistory: (app: OwnedApp) => void;
  onDelete: (app: OwnedApp) => void;
};

/**
 * The app's standalone page, or null when it has none: an MCP server app
 * whose tool needs inputs only opens through chat.
 */
export function standaloneUrl(app: AppListItem): string | null {
  if (app.source === "owned") return appRunUrl(app);
  return app.requiresInput ? null : externalAppRunUrl(app);
}

/**
 * Settings (from the `settings` URL parameter, so a link opens it), version
 * history and delete, for an app's menu. Render `dialogs` once.
 */
export function useAppActionDialogs(): {
  open: Pick<AppActionHandlers, "onSettings" | "onHistory" | "onDelete">;
  dialogs: ReactNode;
} {
  const searchParams = useSearchParams();
  const settingsId = searchParams.get("settings");
  // The dialog fetches the app itself, so the id from the URL is enough.
  const settings = useDialogUrlParam<{ id: string }>({
    paramName: "settings",
    entityFromUrl: settingsId ? { id: settingsId } : null,
  });
  const [history, setHistory] = useState<OwnedApp | null>(null);
  const [deleting, setDeleting] = useState<OwnedApp | null>(null);
  const deleteApp = useDeleteApp();

  return {
    open: {
      onSettings: (app) => settings.open({ id: app.id }),
      onHistory: setHistory,
      onDelete: setDeleting,
    },
    dialogs: (
      <>
        {settings.entity && (
          <AppSettingsDialog
            appId={settings.entity.id}
            open
            onOpenChange={(open) => {
              if (!open) settings.close();
            }}
          />
        )}
        {history && (
          <AppVersionHistoryDialog
            app={history}
            open
            onOpenChange={(open) => {
              if (!open) setHistory(null);
            }}
          />
        )}
        <ConfirmDialog
          open={deleting !== null}
          onOpenChange={(open) => {
            if (!open) setDeleting(null);
          }}
          title={`Delete ${deleting?.name ?? "app"}?`}
          description="The app stops being available to everyone, and this can't be undone here."
          isPending={deleteApp.isPending}
          onConfirm={async () => {
            if (!deleting) return;
            const result = await deleteApp.mutateAsync(deleting.id);
            if (result) setDeleting(null);
          }}
        />
      </>
    ),
  };
}

/**
 * The app's ⋯ menu: its standalone page, an encrypted chat, then Settings,
 * Version history and Delete for an app built here, or its MCP server for
 * one an MCP server provides. Refused items stay listed with their reason.
 */
export function AppMenu({
  app,
  access,
  encryptedChat,
  handlers,
}: {
  app: AppListItem;
  access: AppAccessContext;
  encryptedChat: boolean;
  handlers: AppActionHandlers;
}) {
  const standalone = standaloneUrl(app);
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          icon
          aria-label={`More actions for ${app.name}`}
        >
          <MoreHorizontal />
        </Button>
      </MenuTrigger>
      <MenuContent align="end" className="w-60">
        {standalone && (
          <MenuItem icon={<SquareArrowOutUpRight />} asChild>
            <a href={standalone} target="_blank" rel="noopener noreferrer">
              Open in new tab
            </a>
          </MenuItem>
        )}
        {encryptedChat && (
          <MenuItem
            icon={<EncryptedChatIcon />}
            onSelect={() => handlers.onOpenEncrypted(app)}
          >
            Open as encrypted chat
          </MenuItem>
        )}
        {app.source === "owned" ? (
          <OwnedItems app={app} access={access} handlers={handlers} />
        ) : (
          <MenuItem icon={<Server />} asChild>
            <Link href={`/mcp/registry/${app.catalogId}`}>
              Manage MCP server
            </Link>
          </MenuItem>
        )}
      </MenuContent>
    </Menu>
  );
}

// ===

function OwnedItems({
  app,
  access,
  handlers,
}: {
  app: OwnedApp;
  access: AppAccessContext;
  handlers: AppActionHandlers;
}) {
  const resolved = computeAppAccess(app, access);
  const changeReason = appActionDisabledReason({
    app,
    access: resolved,
    action: "update",
  });
  const deleteReason = appActionDisabledReason({
    app,
    access: resolved,
    action: "delete",
  });
  return (
    <>
      <MenuItem
        icon={<Settings />}
        reason={changeReason}
        onSelect={() => handlers.onSettings(app)}
      >
        Settings
      </MenuItem>
      <MenuItem
        icon={<History />}
        reason={changeReason}
        onSelect={() => handlers.onHistory(app)}
      >
        Version history
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        destructive
        icon={<Trash2 />}
        reason={deleteReason}
        onSelect={() => handlers.onDelete(app)}
      >
        Delete
      </MenuItem>
    </>
  );
}
