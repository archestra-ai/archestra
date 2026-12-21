"use client";

import { getRoleDisplayName } from "@archestra/shared";
import {
  type FilterCategory,
  FilterSearchList,
} from "@/components/kit/filter-bar";
import { useRoles } from "@/lib/role.query";

/**
 * A list's Role filter, for a `FilterBar`: one role, picked from the
 * organization's roles (`?role=`).
 */
export function useRoleFilterCategory({
  role,
  onChange,
}: {
  role: string | null;
  onChange: (role: string | null) => void;
}): FilterCategory {
  const { data: roles = [], isPending } = useRoles();
  const options = roles.map((entry) => ({
    value: entry.role,
    label: entry.predefined ? getRoleDisplayName(entry.role) : entry.name,
    description: entry.description ?? undefined,
  }));
  const picked = options.find((option) => option.value === role);
  return {
    id: "role",
    label: "Role",
    summary: picked?.label ?? (role ? getRoleDisplayName(role) : "Any"),
    active: role !== null,
    onClear: () => onChange(null),
    panel: (
      <FilterSearchList
        kind="single"
        options={options}
        values={role ? [role] : []}
        loading={isPending}
        placeholder="Search roles"
        onSelect={(value) => onChange(value === role ? null : value)}
      />
    ),
  };
}
