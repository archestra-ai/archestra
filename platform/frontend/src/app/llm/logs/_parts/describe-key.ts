import type { archestraApiTypes } from "@archestra/shared";

type VirtualKey = archestraApiTypes.InteractionVirtualKey;

/**
 * One line of prose per key: what kind it is, and who it belongs to.
 *
 * A personal key belongs to its owner, and that owner is who the request is
 * attributed to. A shared key attributes to nobody — but it is not anonymous,
 * so it says what it *is* shared with: the named teams for a team key, the
 * organization plus whoever set it up for an org key.
 */
export function describeKey(key: VirtualKey): string {
  const kind =
    key.keyType === "passthrough" ? "Passthrough key" : "Virtual key";

  return `${kind} · ${describeAssociation(key)}`;
}

function describeAssociation(key: VirtualKey): string {
  if (key.scope === "personal") {
    // `author_id` is ON DELETE SET NULL, so a personal key can outlive its
    // owner. Saying "shared" there would be wrong.
    return key.ownerUserName ?? "owner removed";
  }

  if (key.scope === "team") {
    if (key.teams.length > 0) {
      const names = key.teams.map((team) => team.name).join(", ");
      return `shared with ${names}`;
    }
    // Team-scoped with every assignment removed: nobody reaches it, which is
    // worth saying plainly rather than rendering as a bare "shared".
    return "team key, no team assigned";
  }

  return key.createdByUserName
    ? `shared org-wide, created by ${key.createdByUserName}`
    : "shared org-wide";
}
