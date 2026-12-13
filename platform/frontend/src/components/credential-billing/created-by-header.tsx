"use client";

import { CreatedByCell } from "@/components/created-by-cell";
import { formatDate } from "@/lib/utils/date-time";

type CreatedBy = Parameters<typeof CreatedByCell>[0]["createdBy"];

/**
 * Who made a record and when, for an edit dialog's header: the creator's
 * avatar and name over "Created Oct 7, 2026". Two short lines, so it stays
 * narrow beside the title.
 */
export function CreatedByHeader({
  createdBy,
  createdAt,
}: {
  createdBy: CreatedBy | null | undefined;
  createdAt: Date | string | null | undefined;
}) {
  const created = createdAt
    ? `Created ${formatDate({
        date: new Date(createdAt).toISOString(),
        dateFormat: "MMM d, yyyy",
      })}`
    : null;
  if (!createdBy) {
    return created ? (
      <span className="whitespace-nowrap text-xs text-muted-foreground">
        {created}
      </span>
    ) : null;
  }
  return (
    <CreatedByCell
      createdBy={createdBy}
      secondaryText={created ?? "Creator"}
      className="max-w-48 text-xs"
    />
  );
}
