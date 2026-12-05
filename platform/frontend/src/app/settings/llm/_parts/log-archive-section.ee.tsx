// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
"use client";

import { DocsPage, getDocsUrl } from "@archestra/shared";
import { Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { BlobProviderDialog } from "@/app/settings/blob-providers/_parts/blob-provider-dialog";
import Link from "@/components/link";
import { WithPermissions } from "@/components/roles/with-permissions";
import { SettingsSaveBar } from "@/components/settings/settings-block";
import { PermissionButton } from "@/components/ui/permission-button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useBlobProviders } from "@/lib/blob-provider.query";
import { useLogArchive, useUpdateLogArchive } from "@/lib/log-archive.query";

const NONE = "none";
const DOCS_URL = getDocsUrl(DocsPage.PlatformLogs, "archive-old-logs");

/**
 * Which blob provider the content of old LLM and MCP logs moves to. How old is
 * set for the whole deployment (ARCHESTRA_LOG_ARCHIVE_AFTER_DAYS); nothing
 * moves until both are set.
 */
export function LogArchiveSection() {
  const { data: status } = useLogArchive();
  const { data: providers = [] } = useBlobProviders();
  const update = useUpdateLogArchive();
  const [addOpen, setAddOpen] = useState(false);

  const saved = status?.blobProviderId ?? NONE;
  const [selected, setSelected] = useState(saved);

  // Adopt the server value once it arrives, and again after a save replaces it.
  const lastSaved = useRef(saved);
  useEffect(() => {
    if (lastSaved.current === saved) return;
    lastSaved.current = saved;
    setSelected(saved);
  }, [saved]);

  const afterDays = status?.afterDays ?? 0;
  const archived =
    (status?.archived.interactions ?? 0) + (status?.archived.mcpToolCalls ?? 0);

  return (
    <>
      <section className="space-y-3" aria-labelledby="log-archive-title">
        <h2 id="log-archive-title" className="text-sm font-medium leading-5">
          Archive old logs
        </h2>
        <p
          id="log-archive-description"
          className="text-sm leading-5 text-muted-foreground"
        >
          {afterDays > 0 ? (
            <>
              Move the prompts, responses and tool results of LLM and MCP logs
              older than <strong>{afterDays} days</strong> to your own bucket,
              out of the database. The rows stay in Logs with their model,
              tokens and cost; opening one loads its content back.
            </>
          ) : (
            <>
              Off for this deployment. To move the content of old LLM and MCP
              logs to your own bucket, set{" "}
              <code>ARCHESTRA_LOG_ARCHIVE_AFTER_DAYS</code>, then pick a blob
              provider here.
            </>
          )}{" "}
          <Link href={DOCS_URL} target="_blank" className="underline">
            Learn more
          </Link>
        </p>
        <WithPermissions
          permissions={{ organizationSettings: ["update"] }}
          noPermissionHandle="tooltip"
        >
          {({ hasPermission }) => (
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={selected}
                onValueChange={setSelected}
                disabled={update.isPending || !hasPermission}
              >
                <SelectTrigger
                  className="w-72"
                  aria-label="Blob provider for archived logs"
                  aria-describedby="log-archive-description"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>Don't archive</SelectItem>
                  {providers.map((provider) => (
                    <SelectItem key={provider.id} value={provider.id}>
                      {provider.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <PermissionButton
                permissions={{ organizationSettings: ["update"] }}
                variant="outline"
                size="sm"
                onClick={() => setAddOpen(true)}
              >
                <Plus className="h-4 w-4" />
                Add blob provider
              </PermissionButton>
            </div>
          )}
        </WithPermissions>
        <ArchiveStatus
          lastRunAt={status?.lastRunAt ?? null}
          lastRunStatus={status?.lastRunStatus ?? null}
          lastRunError={status?.lastRunError ?? null}
          archived={archived}
        />
      </section>
      <BlobProviderDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        provider={null}
        addHeading={{
          title: "Add a blob provider for archived logs",
          description:
            "Old log content is written here, one compressed file per log row. The identity needs to read objects as well as write them.",
        }}
        onSaved={(provider) => setSelected(provider.id)}
      />
      <SettingsSaveBar
        hasChanges={selected !== saved}
        isSaving={update.isPending}
        permissions={{ organizationSettings: ["update"] }}
        onSave={async () => {
          await update.mutateAsync(selected === NONE ? null : selected);
        }}
        onCancel={() => setSelected(saved)}
      />
    </>
  );
}

function ArchiveStatus({
  lastRunAt,
  lastRunStatus,
  lastRunError,
  archived,
}: {
  lastRunAt: string | Date | null;
  lastRunStatus: "success" | "failed" | null;
  lastRunError: string | null;
  archived: number;
}) {
  if (!lastRunAt) return null;
  const when = new Date(lastRunAt).toLocaleString();
  if (lastRunStatus === "failed") {
    return (
      <p className="text-sm leading-5 text-destructive">
        The last run failed ({when}): {lastRunError}
      </p>
    );
  }
  const summary = `${archived.toLocaleString()} ${archived === 1 ? "log" : "logs"} archived. Last run ${when}.`;
  return (
    <p className="text-sm leading-5 text-muted-foreground">
      <span>{summary}</span>
    </p>
  );
}
