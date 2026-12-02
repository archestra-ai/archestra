import { getRoleDisplayName } from "@archestra/shared";
import { getFixedRole } from "@archestra/shared/fixed-roles";
import { useMemo } from "react";
import { useRoles } from "@/lib/role.query";

/**
 * Names roles as a person reads them, from the identifiers an assignment
 * stores (`member,ios_devs`): a preset or granular role by its curated name,
 * a custom role by the name its author typed ("iOS devs", never "Ios Devs"
 * rebuilt from `ios_devs`).
 *
 * Before the roles have loaded, and for a viewer who may not read them, a
 * custom role is its identifier with the separators as spaces.
 */
export function useRoleNames(options?: { enabled?: boolean }) {
  const { data: roles } = useRoles(options);
  return useMemo(() => {
    const customNames = new Map(
      (roles ?? [])
        .filter((entry) => !entry.predefined)
        .map((entry) => [entry.role, entry.name]),
    );
    /** One name per role of a comma-separated assignment. */
    return (assignment: string): string[] =>
      assignment
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean)
        .map(
          (value) =>
            getFixedRole(value)?.name ??
            customNames.get(value) ??
            getRoleDisplayName(value),
        );
  }, [roles]);
}
