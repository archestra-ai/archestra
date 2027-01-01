import {
  AGENT_CATALOG_IDS,
  type ResourceAccessRelation,
} from "@archestra/shared";
import { serializeAccess } from "@/components/resource-access-params";

/**
 * The Access filter's options on the agents list. "Built-in" adds the
 * platform's own agents (`builtIn=true`); picked alone it lists only them
 * (`scope=built_in`), as the old list's access filter did.
 */
export type AccessOptionId = "mine" | "shared" | "others" | "builtIn";

export const ACCESS_OPTIONS: Record<
  AccessOptionId,
  { label: string; relations: ResourceAccessRelation[] }
> = {
  mine: { label: "Mine", relations: ["mine"] },
  shared: { label: "Shared with me", relations: ["shared", "org"] },
  others: { label: "Admin access", relations: ["others"] },
  builtIn: { label: "Built-in", relations: [] },
};

export const ACCESS_OPTION_IDS: AccessOptionId[] = [
  "mine",
  "shared",
  "others",
  "builtIn",
];

/** Which options the URL has on. */
export function accessOptionsOn({
  access,
  builtIn,
  builtInOnly,
}: {
  access: ResourceAccessRelation[];
  builtIn: boolean;
  builtInOnly: boolean;
}): AccessOptionId[] {
  if (builtInOnly) return ["builtIn"];
  return ACCESS_OPTION_IDS.filter((id) =>
    id === "builtIn"
      ? builtIn
      : ACCESS_OPTIONS[id].relations.some((relation) =>
          access.includes(relation),
        ),
  );
}

/**
 * The URL params for a new selection, or null when it would list nothing
 * (no option left on).
 */
export function accessParamsFor(
  ids: AccessOptionId[],
  defaultAccess?: ResourceAccessRelation[],
): Record<"access" | "builtIn" | "scope", string | null> | null {
  if (ids.length === 0) return null;
  const relations = ids.flatMap((id) => ACCESS_OPTIONS[id].relations);
  const builtIn = ids.includes("builtIn");
  if (relations.length === 0) {
    // Built-in alone: only the platform's own agents.
    return { access: null, builtIn: null, scope: "built_in" };
  }
  return {
    access: serializeAccess(relations, defaultAccess),
    builtIn: builtIn ? "true" : null,
    scope: null,
  };
}

/** Runtime filter values the catalog API takes. */
export const RUNTIME_OPTIONS = [
  "chat",
  "custom",
  ...AGENT_CATALOG_IDS,
] as const;
export type RuntimeOption = (typeof RUNTIME_OPTIONS)[number];

export function parseRuntime(value: string | null): RuntimeOption | undefined {
  return RUNTIME_OPTIONS.find((option) => option === value);
}

export const SORT_FIELDS = [
  "name",
  "createdAt",
  "team",
  "toolsCount",
  "subagentsCount",
  "lastUsedAt",
] as const;
export type SortField = (typeof SORT_FIELDS)[number];

export function parseSortField(value: string | null): SortField | undefined {
  return SORT_FIELDS.find((field) => field === value);
}
