"use client";

import { Loader2 } from "lucide-react";
import { describeIdentity } from "@/app/settings/blob-providers/_parts/blob-providers-table";
import { Chip } from "@/components/kit/chip";
import { Tooltip } from "@/components/kit/tooltip";
import type { BlobProvider } from "@/lib/blob-provider.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import type { BlobProviderTestResult } from "./use-blob-provider-tests";

export const BLOB_PROVIDERS_HREF = "/next/settings/blob-providers";

export function blobProviderHref(id: string) {
  return `${BLOB_PROVIDERS_HREF}/${id}`;
}

/**
 * Who the provider signs in as ("Access key") and the detail under it ("Key
 * stored"); `missing` when the credentials it needs are not stored.
 */
export function blobProviderIdentity(provider: BlobProvider) {
  const { title, detail, missing } = describeIdentity(provider);
  return {
    title,
    // Facts are phrases, not dot-separated lists.
    detail: detail.replaceAll(" · ", ", ").replaceAll(" ••••", " stored"),
    missing: !!missing,
  };
}

/**
 * The last connection test, beside the provider's name: running, works, or
 * failed with the provider's own error on hover.
 */
export function TestResultChip({
  testing,
  result,
}: {
  testing: boolean;
  result: BlobProviderTestResult | undefined;
}) {
  if (testing) {
    return (
      <Chip
        tone="muted"
        icon={<Loader2 aria-hidden className="animate-spin" />}
      >
        Testing…
      </Chip>
    );
  }
  if (!result) return null;
  return (
    <Tooltip
      content={
        <span className="block space-y-1">
          <span className="block">
            {`Tested ${formatRelativeTimeFromNow(result.at)}`}
          </span>
          {result.message && (
            <span className="block break-words">{result.message}</span>
          )}
        </span>
      }
    >
      <span
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- focus shows when it was tested and the provider's error
        tabIndex={0}
        className="inline-flex shrink-0 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
      >
        <Chip tone={result.success ? "success" : "destructive"} dot>
          {result.success ? "Connection works" : "Connection failed"}
        </Chip>
      </span>
    </Tooltip>
  );
}
