"use client";

import type { ReactNode } from "react";
import type { UseFormReturn } from "react-hook-form";
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useFeature } from "@/lib/config/config.query";
import { useAppName } from "@/lib/hooks/use-app-name";

interface GoogleDriveConfigFieldsProps {
  // oxlint-disable-next-line typescript/no-explicit-any -- form type is generic across different form schemas
  form: UseFormReturn<any>;
  prefix?: string;
}

/** The default when nothing has been chosen — the pre-auth-mode behavior. */
export const DEFAULT_GDRIVE_AUTH_MODE = "service_account";

/**
 * Which identity the connector acts as. Deliberately the first thing asked,
 * because it decides both what credential is needed and how much of Drive
 * ends up indexed — and because the old connector inferred it from whether
 * the pasted credential happened to be JSON, which is not a decision anyone
 * made on purpose.
 */
export function GoogleDriveAuthFields({
  form,
  prefix = "config",
  authModeDescription,
}: GoogleDriveConfigFieldsProps & {
  /**
   * Auto-sync requirement line, passed by the dialogs only in the individual
   * ("One Google account") mode: that mode pastes no credential, so the mode
   * picker itself is the closest thing to a credential input on the form.
   */
  authModeDescription?: ReactNode;
}) {
  const appName = useAppName();
  const oauth = useFeature("kbGoogleDriveOAuth");
  // Left undefined for a connector predating auth modes. Those still infer the
  // identity from their credential's shape, and naming a mode they are not in
  // would be a lie the first save turned true.
  const authMode = form.watch(`${prefix}.authMode`) as string | undefined;
  const folderId = form.watch(`${prefix}.folderId`) as string | undefined;
  const driveIds = form.watch(`${prefix}.driveIds`) as
    | string
    | string[]
    | undefined;
  const isScoped = Boolean(folderId) || Boolean(driveIds?.length);

  return (
    <div className="space-y-4">
      <FormField
        control={form.control}
        name={`${prefix}.authMode`}
        render={({ field }) => (
          <FormItem>
            <FormLabel>How should {appName} reach Drive?</FormLabel>
            <FormDescription>
              {authMode === "service_account_delegated" &&
                (isScoped
                  ? "The service account impersonates the admin below and indexes only the folder or drives named under Advanced."
                  : "The service account impersonates users across your domain: every shared drive, plus every user's My Drive. Nothing has to be shared by hand.")}
              {authMode === "oauth" &&
                (oauth?.configured
                  ? `Connect one Google account after saving. ${appName} indexes exactly what that person can already see.`
                  : "This deployment has no Google OAuth client. Set ARCHESTRA_KNOWLEDGE_BASE_GOOGLE_DRIVE_OAUTH_CLIENT_ID and ARCHESTRA_KNOWLEDGE_BASE_GOOGLE_DRIVE_OAUTH_CLIENT_SECRET to offer this mode.")}
              {authMode === "service_account" &&
                "The service account sees only what has been shared with its own email address — every folder, by hand, forever."}
              {!authMode &&
                "This connector predates auth modes and still works out its identity from the credential it holds. Pick a mode to state it explicitly."}{" "}
              {authModeDescription}
            </FormDescription>
            <Select
              value={(field.value as string) ?? ""}
              onValueChange={field.onChange}
            >
              <FormControl>
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Set by the credential (choose to change)" />
                </SelectTrigger>
              </FormControl>
              <SelectContent>
                <SelectItem value="service_account_delegated">
                  Google Workspace domain (recommended)
                </SelectItem>
                <SelectItem value="oauth" disabled={!oauth?.configured}>
                  One Google account
                  {oauth?.configured ? "" : " — not configured"}
                </SelectItem>
                <SelectItem value="service_account">
                  Service account only
                </SelectItem>
              </SelectContent>
            </Select>
            <FormMessage />
          </FormItem>
        )}
      />

      {authMode === "service_account_delegated" && (
        <FormField
          control={form.control}
          name={`${prefix}.delegatedAdminEmail`}
          rules={{ required: "A delegated admin email is required" }}
          render={({ field }) => (
            <FormItem>
              <FormLabel>Delegated admin email</FormLabel>
              <FormDescription>
                A Workspace admin the service account impersonates. Authorize
                its client ID for domain-wide delegation in the Google Admin
                console first — Security → Access and data control → API
                controls.
              </FormDescription>
              <FormControl>
                <Input
                  type="email"
                  placeholder="admin@yourcompany.com"
                  {...field}
                  value={(field.value as string) ?? ""}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      )}

      {authMode === "oauth" && oauth?.configured && (
        <p className="rounded-lg border bg-muted/40 p-3 text-[0.8rem] text-muted-foreground">
          Save the connector, then choose{" "}
          <strong>Connect Google account</strong>. Your Google OAuth client must
          list this redirect URI:{" "}
          <code className="break-all">{oauth.redirectUri}</code>
        </p>
      )}
    </div>
  );
}

export function GoogleDriveConfigFields({
  form,
  prefix = "config",
}: GoogleDriveConfigFieldsProps) {
  return (
    <div className="space-y-4">
      <FormField
        control={form.control}
        name={`${prefix}.driveIds`}
        render={({ field }) => (
          <FormItem>
            <FormLabel>Drive IDs (optional)</FormLabel>
            <FormDescription>
              Comma-separated list of shared drive IDs to sync. Providing Drive
              IDs automatically enables shared-drive sync. Leave blank to sync
              files from My Drive.
            </FormDescription>
            <FormControl>
              <Input
                placeholder="0ABcDeFgHiJkLmN, 0OpQrStUvWxYz"
                {...field}
                value={(field.value as string) ?? ""}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name={`${prefix}.folderId`}
        render={({ field }) => (
          <FormItem>
            <FormLabel>Folder ID (optional)</FormLabel>
            <FormDescription>
              Restrict sync to a specific folder. Find the folder ID in the
              Google Drive URL.
            </FormDescription>
            <FormControl>
              <Input
                placeholder="1AbCdEfGhIjKlMnOpQrStUv"
                {...field}
                value={(field.value as string) ?? ""}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name={`${prefix}.fileTypes`}
        render={({ field }) => (
          <FormItem>
            <FormLabel>File Types (optional)</FormLabel>
            <FormDescription>
              Comma-separated list of file extensions to include. Leave blank to
              sync all supported file types.
            </FormDescription>
            <FormControl>
              <Input
                placeholder=".pdf, .docx, .md"
                {...field}
                value={(field.value as string) ?? ""}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name={`${prefix}.recursive`}
        render={({ field }) => (
          <FormItem className="flex items-center justify-between rounded-lg border p-3">
            <div className="space-y-0.5">
              <FormLabel>Recursive Traversal</FormLabel>
              <FormDescription>
                Sync files from all nested subfolders (enabled by default).
                Without a Folder ID, all drive files are synced regardless.
              </FormDescription>
            </div>
            <FormControl>
              <Switch
                checked={field.value ?? true}
                onCheckedChange={field.onChange}
              />
            </FormControl>
          </FormItem>
        )}
      />
    </div>
  );
}
