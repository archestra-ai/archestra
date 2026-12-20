/**
 * The gateways pinned for the viewer without their pinning them, each with
 * why ("Personal", "Connect default"). One gateway can be both.
 */
export function collectPinReasons(
  entries: Array<[string | null | undefined, string]>,
): Array<{ id: string; reasons: string[] }> {
  const byId = new Map<string, string[]>();
  for (const [id, reason] of entries) {
    if (!id) continue;
    byId.set(id, [...(byId.get(id) ?? []), reason]);
  }
  return [...byId].map(([id, reasons]) => ({ id, reasons }));
}

/**
 * The pinned tiles in order: the automatic pins first, then the viewer's own
 * pins (newest first, as the list answers them), each gateway once. A pin
 * the viewer made can be taken back only when it is not also automatic.
 */
export function pinnedTileOrder({
  automatic,
  pinnedIds,
}: {
  automatic: Array<{ id: string; reasons: string[] }>;
  pinnedIds: readonly string[];
}): Array<{ id: string; reasons: string[] | null; unpinnable: boolean }> {
  const automaticIds = new Set(automatic.map(({ id }) => id));
  const own = new Set(pinnedIds);
  return [
    ...automatic.map(({ id, reasons }) => ({
      id,
      reasons,
      unpinnable: false,
    })),
    ...pinnedIds
      .filter((id) => !automaticIds.has(id))
      .filter((id, index, ids) => ids.indexOf(id) === index)
      .map((id) => ({ id, reasons: null, unpinnable: own.has(id) })),
  ];
}

export type GatewayIdentity = {
  name: string;
  icon: string | null;
  description: string;
};

/** The names of the identity fields that differ from what is saved. */
export function identityChanges(
  saved: GatewayIdentity,
  draft: GatewayIdentity,
): string[] {
  return [
    saved.name !== draft.name.trim() && "Name",
    (saved.icon ?? null) !== (draft.icon ?? null) && "Icon",
    saved.description.trim() !== draft.description.trim() && "Description",
  ].filter((name): name is string => typeof name === "string");
}
