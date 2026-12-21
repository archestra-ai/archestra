// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { formatDistanceToNow } from "date-fns/formatDistanceToNow";
import type { ReactNode } from "react";
import type { SectionStatus } from "@/app/settings/knowledge/knowledge-validation";
import { PlainButton } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { Tooltip } from "@/components/kit/tooltip";

/**
 * Where a section's connection check stands, beside its name: nothing until
 * it has been tested or saved.
 */
export function ConnectionChip({ status }: { status: SectionStatus }) {
  if (status.status === "testing")
    return (
      <Chip tone="info" dot>
        Testing
      </Chip>
    );
  if (status.status === "connected")
    return (
      <Chip tone="success" dot>
        Connected
      </Chip>
    );
  if (status.status === "failed")
    return <Chip tone="destructive">Couldn&apos;t connect</Chip>;
  return null;
}

/**
 * Where BM25 keyword ranking stands, in a few words beside its name: the
 * statistics it scores from are rebuilt in the background, so until a
 * rebuild, newly indexed documents rank with PostgreSQL's own ranking. What
 * that means is in the chip's tooltip, so the chip stays a glance.
 */
export function KeywordRankingChip({
  status,
}: {
  status: archestraApiTypes.GetKeywordRankingStatusResponses["200"];
}) {
  if (status.refreshing)
    return (
      <output>
        <Chip tone="info" dot>
          Updating statistics
        </Chip>
      </output>
    );
  // Before the failure: a rebuild covers the whole deployment, so an
  // organization with nothing indexed would otherwise see a failure that has
  // nothing to do with it.
  if (status.status === "no_documents")
    return (
      <Tip content="Ranking statistics build after the first sync indexes documents.">
        <Chip>No documents indexed yet</Chip>
      </Tip>
    );
  if (status.lastRefreshFailed)
    return (
      <Tip content="The last rebuild of the ranking statistics didn't finish. Searches keep using the last good statistics; the server logs have the error.">
        <Chip tone="destructive">
          {status.nextRefreshAt
            ? `Statistics update failed, retrying ${inFromNow(status.nextRefreshAt)}`
            : "Statistics update failed"}
        </Chip>
      </Tip>
    );
  if (status.status === "pending")
    return (
      <Tip content="Documents indexed since the last statistics update rank with PostgreSQL's built-in ranking until the next one.">
        <Chip tone="warning" dot>
          {status.nextRefreshAt
            ? `Building statistics, ready ${inFromNow(status.nextRefreshAt)}`
            : "Building statistics"}
        </Chip>
      </Tip>
    );
  return (
    <output>
      <Chip tone="success" dot>
        {status.lastRefreshedAt
          ? `Ready, refreshed ${formatDistanceToNow(
              new Date(status.lastRefreshedAt),
              { addSuffix: true },
            )}`
          : "Ready"}
      </Chip>
    </output>
  );
}

// === Internal helpers

/** A live chip with its consequence on hover; focusable for the keyboard. */
function Tip({ content, children }: { content: string; children: ReactNode }) {
  return (
    <Tooltip content={content}>
      <PlainButton className="rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
        {children}
      </PlainButton>
    </Tooltip>
  );
}

/**
 * "in 40 minutes" for a future time, "shortly" for one already past: the
 * timestamp says when a rebuild is due, and a backed-up queue can leave it
 * behind, where date-fns would read "less than a minute ago".
 */
function inFromNow(timestamp: string): string {
  const due = new Date(timestamp);
  if (due.getTime() <= Date.now()) return "shortly";
  return formatDistanceToNow(due, { addSuffix: true });
}
