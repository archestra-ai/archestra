import type { CreatedBy } from "@archestra/shared";

/** The name a creator goes by: their name, else their email. */
export function creatorLabel(createdBy: CreatedBy): string {
  return createdBy.name || createdBy.email || "Unknown user";
}

/** Up to two initials of a creator's label, for an avatar. */
export function creatorInitials(createdBy: CreatedBy): string {
  const parts = creatorLabel(createdBy).trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "U";
  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}
