"use client";

import type { Permissions } from "@archestra/shared";
import {
  type FilterCategory,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
import { useHasPermissions } from "@/lib/auth/auth.query";

export type ListStatus = "active" | "deleted";

const STATUS_LABELS: Record<ListStatus, string> = {
  active: "Active",
  deleted: "Deleted",
};

/**
 * The `?status=` filter (active or deleted items) as a category of a kit
 * `FilterBar`, for lists whose items are soft-deleted (skills, plugins,
 * gateways, agents). Only people who can delete see it: deleted items are
 * theirs to restore or remove for good. The list page keeps the value in
 * its URL, as the old lists' `ResourceDeletedStatusFilter` does.
 */
export function useStatusFilterCategory({
  value,
  onChange,
  deletePermission,
  deletePermissionScope,
}: {
  value: ListStatus;
  onChange: (value: ListStatus) => void;
  deletePermission: Permissions;
  /** Checks `deletePermission` as a grant at this scope (e.g. `*`). */
  deletePermissionScope?: string;
}): FilterCategory {
  const { data: canDelete } = useHasPermissions(
    deletePermission,
    deletePermissionScope,
  );
  return {
    id: "status",
    label: "Status",
    summary: STATUS_LABELS[value],
    active: value !== "active",
    // Stays listed while set, so a deleted view can always be left.
    visible: canDelete === true || value !== "active",
    onClear: () => onChange("active"),
    panel: (
      <FilterSingleChoice
        options={(["active", "deleted"] as const).map((status) => ({
          value: status,
          label: STATUS_LABELS[status],
        }))}
        value={value}
        onChange={(next) => onChange(next as ListStatus)}
      />
    ),
  };
}
