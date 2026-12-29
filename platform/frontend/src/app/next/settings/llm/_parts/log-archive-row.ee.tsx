// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
"use client";

import { DocsPage, getDocsUrl } from "@archestra/shared";
import { RowListItem } from "@/components/kit/row-list";
import Link from "@/components/link";
import type { LogArchiveStatus } from "@/lib/log-archive.query";
import { BlobProviderPicker } from "../../_parts/blob-provider-picker";

/**
 * Which blob provider the content of old LLM and MCP logs moves to. How old
 * is set for the whole deployment (ARCHESTRA_LOG_ARCHIVE_AFTER_DAYS); nothing
 * moves until both are set. Under the choice: how many logs moved and when
 * the last run was, or why it failed, with the error behind the row's
 * details. The page owns the value and saves it with its other settings.
 */
export function LogArchiveRow({
  status,
  value,
  noneValue,
  onValueChange,
  disabled,
}: {
  status: LogArchiveStatus | null | undefined;
  /** A blob provider's id, or `noneValue`. */
  value: string;
  /** The value that stands for "don't archive". */
  noneValue: string;
  onValueChange: (value: string) => void;
  disabled: boolean;
}) {
  const afterDays = status?.afterDays ?? 0;
  const failed = status?.lastRunStatus === "failed" && !!status.lastRunAt;
  return (
    <RowListItem
      wrap
      title="Archive old logs"
      description={
        <span className="block space-y-1">
          <span className="block">
            {afterDays > 0 ? (
              <>
                Moves the prompts, responses and tool results of logs older than{" "}
                {afterDays} days to your own bucket. The rows stay in Logs with
                their model, tokens and cost.
              </>
            ) : (
              <>
                Off for this deployment until{" "}
                <code className="font-mono">
                  ARCHESTRA_LOG_ARCHIVE_AFTER_DAYS
                </code>{" "}
                is set.
              </>
            )}{" "}
            <Link
              href={DOCS_URL}
              target="_blank"
              className="text-link underline-offset-4 hover:underline"
            >
              Learn more
            </Link>
          </span>
          <ArchiveRunLine status={status} />
        </span>
      }
      details={
        failed && status?.lastRunError ? (
          <pre className="font-mono whitespace-pre-wrap break-words">
            {status.lastRunError}
          </pre>
        ) : undefined
      }
      detailsLabel="error"
      trailing={
        <BlobProviderPicker
          aria-label="Blob provider for archived logs"
          className="w-64"
          value={value}
          disabled={disabled}
          onValueChange={onValueChange}
          none={{ value: noneValue, label: "Don't archive" }}
          addHeading={{
            title: "Add a blob provider for archived logs",
            description:
              "Old log content is written here, one compressed file per log row. The identity needs to read objects as well as write them.",
          }}
        />
      }
    />
  );
}

// === Internal helpers

const DOCS_URL = getDocsUrl(DocsPage.PlatformLogs, "archive-old-logs");

/** The last run: what it moved, or that it failed and retries. */
function ArchiveRunLine({
  status,
}: {
  status: LogArchiveStatus | null | undefined;
}) {
  if (!status?.lastRunAt) return null;
  const when = new Date(status.lastRunAt).toLocaleString();
  if (status.lastRunStatus === "failed") {
    return (
      <span role="alert" className="block text-danger">
        The last run failed on {when}. It retries every few minutes.
      </span>
    );
  }
  const archived = status.archived.interactions + status.archived.mcpToolCalls;
  return (
    <span className="block">
      {archived.toLocaleString()} {archived === 1 ? "log" : "logs"} archived,
      last run {when}.
    </span>
  );
}
