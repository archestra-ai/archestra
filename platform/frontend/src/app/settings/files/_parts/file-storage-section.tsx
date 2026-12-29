"use client";

import { DocsPage, getDocsUrl } from "@archestra/shared";
import { useState } from "react";
import { BlobProviderDialog } from "@/app/settings/blob-providers/_parts/blob-provider-dialog";
import { BlobProviderSelect } from "@/components/blob-provider-select";
import Link from "@/components/link";
import { WithPermissions } from "@/components/roles/with-permissions";
import { useBlobProviders } from "@/lib/blob-provider.query";

/** The picker value that stands for "no blob provider". */
export const FILE_STORAGE_DATABASE = "database";

const DOCS_URL = getDocsUrl(DocsPage.PlatformBlobProviders, "file-storage");

/**
 * Where new uploaded files are stored: the database, or one of the
 * organization's blob providers. The page owns the value and saves it with its
 * other settings.
 */
export function FileStorageSection({
  value,
  onValueChange,
  disabled,
}: {
  /** A blob provider id, or {@link FILE_STORAGE_DATABASE}. */
  value: string;
  onValueChange: (value: string) => void;
  disabled: boolean;
}) {
  const { data: providers = [] } = useBlobProviders();
  const [addOpen, setAddOpen] = useState(false);

  return (
    <section className="space-y-3" aria-labelledby="file-storage-title">
      <h2 id="file-storage-title" className="text-sm font-medium leading-5">
        File Storage
      </h2>
      <div className="flex items-center justify-between gap-4">
        <p
          id="file-storage-description"
          className="text-sm leading-5 text-muted-foreground"
        >
          Where files that users upload and agents save, knowledge base files
          and room files are stored. A change applies to new files; files
          already stored stay where they are.{" "}
          <Link href={DOCS_URL} target="_blank" className="underline">
            Learn more
          </Link>
        </p>
        <WithPermissions
          permissions={{ organizationSettings: ["update"] }}
          noPermissionHandle="tooltip"
        >
          {({ hasPermission }) => (
            <BlobProviderSelect
              className="w-64 shrink-0"
              ariaLabel="File storage"
              aria-describedby="file-storage-description"
              providers={providers}
              value={value}
              onValueChange={onValueChange}
              onAddProvider={() => setAddOpen(true)}
              noneOption={{ value: FILE_STORAGE_DATABASE, label: "Database" }}
              disabled={disabled || !hasPermission}
            />
          )}
        </WithPermissions>
      </div>
      <BlobProviderDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        provider={null}
        addHeading={{
          title: "Add a blob provider for uploaded files",
          description:
            "Uploaded files are written here, one object per file. The identity needs to list and read objects as well as write and delete them.",
        }}
        onSaved={(provider) => onValueChange(provider.id)}
      />
    </section>
  );
}
