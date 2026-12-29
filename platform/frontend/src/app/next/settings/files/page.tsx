"use client";

import { DocsPage, getDocsUrl, type Permissions } from "@archestra/shared";
import { useState } from "react";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { SaveBar } from "@/components/kit/save-bar";
import { SectionStack } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { Switch } from "@/components/kit/switch";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import {
  useOrganization,
  useUpdateSecuritySettings,
} from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import { BlobProviderPicker } from "../_parts/blob-provider-picker";

/**
 * Files across the organization: whether people can upload them in chat,
 * and where uploaded, knowledge base and room files are stored. Edited in
 * place; the save bar saves both.
 */
export default function NextFilesSettingsPage() {
  usePageTitle("Files");
  const organization = useOrganization();
  const { data: canEdit } = useHasPermissions(UPDATE);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title="Files" />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        {organization.data ? (
          <FilesForm
            uploads={organization.data.allowChatFileUploads ?? true}
            storage={
              organization.data.fileStorageBlobProviderId ?? DATABASE_STORAGE
            }
            canEdit={canEdit === true}
          />
        ) : organization.isError ? (
          <LoadError
            title="Couldn't load file settings"
            error={organization.error}
            onRetry={() => void organization.refetch()}
          />
        ) : (
          <Skeleton className="h-28 w-full" />
        )}
      </div>
    </div>
  );
}

// === Internal helpers

const UPDATE: Permissions = { organizationSettings: ["update"] };

/** The picker value that stands for "no blob provider". */
const DATABASE_STORAGE = "database";

const DOCS_URL = getDocsUrl(DocsPage.PlatformBlobProviders, "file-storage");

function FilesForm({
  uploads: savedUploads,
  storage: savedStorage,
  canEdit,
}: {
  uploads: boolean;
  storage: string;
  canEdit: boolean;
}) {
  const appName = useAppName();
  // Only what was changed: a refetch updates the rest.
  const [edits, setEdits] = useState<{ uploads?: boolean; storage?: string }>(
    {},
  );
  const uploads = edits.uploads ?? savedUploads;
  const storage = edits.storage ?? savedStorage;
  const update = useUpdateSecuritySettings(
    "File settings saved",
    "Couldn't save file settings",
  );
  const uploadsChanged = uploads !== savedUploads;
  const storageChanged = storage !== savedStorage;
  const changes = [
    uploadsChanged && "Uploads in chat",
    storageChanged && "File storage",
  ].filter((change): change is string => !!change);

  const save = async () => {
    if (!canEdit || changes.length === 0 || update.isPending) return;
    try {
      await update.mutateAsync({
        ...(uploadsChanged ? { allowChatFileUploads: uploads } : {}),
        ...(storageChanged
          ? {
              fileStorageBlobProviderId:
                storage === DATABASE_STORAGE ? null : storage,
            }
          : {}),
      });
      setEdits({});
    } catch {
      // The mutation says what went wrong; the changes stay to retry.
    }
  };

  return (
    <>
      <UnsavedPageGuard changes={changes} onSave={() => void save()} />
      <SectionStack>
        {!canEdit && (
          <Notice tone="info">
            Your role can't change organization settings.
          </Notice>
        )}
        <RowList aria-label="File settings">
          <RowListItem
            title="Uploads in chat"
            description={`Lets people attach files in the ${appName} chat. Files and their text may be sent to the chat's AI provider, so turn this on only if your data policies allow it.`}
            trailing={
              <Switch
                aria-label="Uploads in chat"
                checked={uploads}
                disabled={!canEdit || update.isPending}
                onCheckedChange={(on) =>
                  setEdits((current) => ({ ...current, uploads: on }))
                }
              />
            }
          />
          <RowListItem
            wrap
            title="File storage"
            description={
              <span>
                Where uploaded, knowledge base and room files go. Files already
                stored stay where they are.{" "}
                <Link
                  href={DOCS_URL}
                  target="_blank"
                  className="text-link underline-offset-4 hover:underline"
                >
                  Learn more
                </Link>
              </span>
            }
            trailing={
              <BlobProviderPicker
                aria-label="File storage"
                className="w-64"
                value={storage}
                disabled={!canEdit || update.isPending}
                onValueChange={(next) =>
                  setEdits((current) => ({ ...current, storage: next }))
                }
                none={{ value: DATABASE_STORAGE, label: "Database" }}
                addHeading={{
                  title: "Add a blob provider for files",
                  description:
                    "Files are written here, one object per file. The identity needs to list and read objects as well as write and delete them.",
                }}
              />
            }
          />
        </RowList>
      </SectionStack>
      {canEdit && (
        <SaveBar
          changes={changes}
          saving={update.isPending}
          onDiscard={() => setEdits({})}
          onSave={() => void save()}
        />
      )}
    </>
  );
}
