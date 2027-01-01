"use client";

import type {
  Permissions,
  ResourceAccessRelation,
  ScopedResource,
} from "@archestra/shared";
import {
  type FilterCategory,
  FilterMultiChoice,
  summarizeSelection,
} from "@/components/kit/filter-bar";
import { useSubjectFilterCategory } from "@/components/list-filters/subject-filter";
import { useResourceAccessParam } from "@/components/resource-access-filter";
import { serializeAccess } from "@/components/resource-access-params";
import { useHasPermissions } from "@/lib/auth/auth.query";

/**
 * The old lists' `ResourceAccessFilter` as categories of a kit `FilterBar`:
 * Access (Mine, Shared with me, and Admin access for whoever reads every
 * object of the type), then Shared with and Owner, which only matter with
 * Admin access on. The values live in the `access`, `sharedWith` and
 * `owner` URL parameters, read with `useResourceAccessParam`.
 *
 * `onChange` receives the parameters to write; the page adds its own page
 * reset. `visible: false` leaves all three out (a trash view).
 */
export function useAccessFilterCategories({
  resource,
  onChange,
  visible = true,
  defaultAccess,
}: {
  resource: ScopedResource;
  onChange: (updates: Record<AccessParam, string | null>) => void;
  visible?: boolean;
  /** What shows while the URL names no access. */
  defaultAccess?: ResourceAccessRelation[];
}): FilterCategory[] {
  const { access, sharedWith, owner } = useResourceAccessParam({
    defaultAccess,
  });
  const { data: readsEveryObject } = useHasPermissions(
    { [resource]: ["read"] } as Permissions,
    "*",
  );
  const isOn = (id: AccessOptionId) =>
    ACCESS_OPTIONS[id].relations.some((relation) => access.includes(relation));
  // A bookmarked selection that holds "others" keeps the option, so it can
  // still be turned off.
  const options = ACCESS_OPTION_IDS.filter(
    (id) => id !== "others" || readsEveryObject === true || isOn("others"),
  );
  const adminAccess = isOn("others");
  const update = (changes: Partial<Record<AccessParam, string | null>>) =>
    onChange({
      access: serializeAccess(access, defaultAccess),
      sharedWith: sharedWith?.length ? sharedWith.join(",") : null,
      owner: owner?.length ? owner.join(",") : null,
      ...changes,
    });

  const sharedWithCategory = useSubjectFilterCategory({
    kind: "sharedWith",
    resource,
    value: sharedWith ?? [],
    visible: visible && (adminAccess || !!sharedWith),
    onChange: (next) =>
      update({ sharedWith: next.length > 0 ? next.join(",") : null }),
  });
  const ownerCategory = useSubjectFilterCategory({
    kind: "owner",
    resource,
    value: owner ?? [],
    visible: visible && (adminAccess || !!owner),
    onChange: (next) =>
      update({ owner: next.length > 0 ? next.join(",") : null }),
  });

  return [
    {
      id: "access",
      label: "Access",
      summary: summarizeSelection(
        options.filter(isOn).map((id) => ACCESS_OPTIONS[id].label),
      ),
      active: serializeAccess(access, defaultAccess) !== null,
      visible,
      onClear: () => onChange({ access: null, sharedWith: null, owner: null }),
      panel: (
        <FilterMultiChoice
          options={options.map((id) => ({
            value: id,
            label: ACCESS_OPTIONS[id].label,
          }))}
          values={options.filter(isOn)}
          onChange={(ids) => {
            const next = ids.flatMap(
              (id) => ACCESS_OPTIONS[id as AccessOptionId].relations,
            );
            // At least one kind of access stays on: none would list nothing.
            if (next.length === 0) return;
            const keepsAdmin = next.includes("others");
            update({
              access: serializeAccess(next, defaultAccess),
              // Shown only with Admin access: never left filtering while hidden.
              ...(keepsAdmin ? {} : { sharedWith: null, owner: null }),
            });
          }}
        />
      ),
    },
    sharedWithCategory,
    ownerCategory,
  ];
}

// ===

type AccessParam = "access" | "sharedWith" | "owner";

type AccessOptionId = "mine" | "shared" | "others";

const ACCESS_OPTIONS: Record<
  AccessOptionId,
  { label: string; relations: ResourceAccessRelation[] }
> = {
  mine: { label: "Mine", relations: ["mine"] },
  shared: { label: "Shared with me", relations: ["shared", "org"] },
  others: { label: "Admin access", relations: ["others"] },
};

const ACCESS_OPTION_IDS: AccessOptionId[] = ["mine", "shared", "others"];
