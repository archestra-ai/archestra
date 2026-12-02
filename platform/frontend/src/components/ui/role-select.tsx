// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import { type PredefinedRoleName, roleDisplayNames } from "@archestra/shared";
import { findUngrantablePermissions } from "@archestra/shared/access-control";
import { ShieldAlert } from "lucide-react";
import type * as React from "react";
import { filterControlClass } from "@/components/filter-bar";
import { RoleOptionLabel } from "@/components/role-type-icon";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { useAllPermissions } from "@/lib/auth/auth.query";
import { useRoles } from "@/lib/role.query";
import { RolePicker } from "./role-picker";

interface RoleSelectProps {
  mode?: "assignment" | "filter";
  allOptionValue?: string;
  multiple?: boolean;
  maxBadgeDisplay?: number;
  allowEmpty?: boolean;
  value?: string;
  onValueChange?: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  /** data-testid attribute */
  "data-testid"?: string;
  /** Additional class name for the trigger */
  className?: string;
  /** ID for the select trigger */
  id?: string;
  /**
   * Accessible name for the trigger, for pickers with no `<Label htmlFor>` of
   * their own — `role="combobox"` takes its name from the author rather than
   * from the trigger's contents.
   */
  ariaLabel?: string;
  /** Forwarded to the trigger by a `FormControl` wrapper. */
  "aria-describedby"?: string;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  /**
   * When true (default), roles carrying permissions the current user does not
   * hold are disabled with an explanation — the server enforces the same
   * no-escalation rule on every grant path, so offering them would only lead
   * to a rejection. Turn off for pickers that CONFIGURE a mapping rather than
   * grant a role (e.g. identity-provider role mappings, applied by the IdP).
   */
  restrictToGrantable?: boolean;
}

/** `resource:action` pairs the current user can't grant for a role, or [] when unrestricted/loading. */
function useUngrantablePermissions(enabled: boolean) {
  const { data: userPermissions } = useAllPermissions();
  if (!enabled || !userPermissions) return () => [] as string[];
  return (rolePermission: Record<string, string[]> | undefined) =>
    rolePermission
      ? findUngrantablePermissions(userPermissions, rolePermission)
      : [];
}

function UngrantableHint({ missing }: { missing: string[] }) {
  const shown = missing.slice(0, 2).join(", ");
  const more = missing.length - 2;
  return (
    <span className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
      <ShieldAlert className="h-3 w-3 shrink-0" />
      <span>
        Grants permissions you don't hold: {shown}
        {more > 0 ? <span> and {more} more</span> : null}
      </span>
    </span>
  );
}

/**
 * The role picker, searchable like the platform's other pickers over a list
 * that has no fixed ceiling: an organization can define as many custom roles
 * as it likes, and scrolling a flat list to find one stops working long before
 * that. Search covers the role's display name and its identifier, since the
 * identifier is what the API and the IdP mappings speak in.
 */
export function RoleSelect({
  mode = "assignment",
  allOptionValue = "all",
  multiple = false,
  maxBadgeDisplay = 3,
  allowEmpty = false,
  value,
  onValueChange,
  placeholder = "Select role",
  disabled,
  "data-testid": testId,
  className,
  id,
  ariaLabel,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  restrictToGrantable = true,
}: RoleSelectProps) {
  const { data: roles = [], isPending } = useRoles();
  const ungrantableFor = useUngrantablePermissions(
    mode === "assignment" && restrictToGrantable,
  );

  const items = roles.map((role) => {
    const missing = ungrantableFor(role.permission);
    // The same rule as the grouped picker: a preset by its curated name, any
    // other role by the name it carries. A custom role's name is what its
    // author typed, so it is not re-capitalised ("iOS devs").
    const label =
      roleDisplayNames[role.role as PredefinedRoleName] ?? role.name;
    return {
      value: role.role,
      label,
      description: role.description ?? undefined,
      // The identifier is what an admin sees in the API and in IdP mappings,
      // so a search for it should find the role even when the display name
      // has been edited away from it.
      searchText: `${label} ${role.role} ${role.description ?? ""}`,
      disabled: missing.length > 0,
      content: (
        <span className="flex flex-col items-start">
          <RoleOptionLabel predefined={role.predefined} label={label} />
          {missing.length > 0 ? <UngrantableHint missing={missing} /> : null}
        </span>
      ),
      // The trigger shows the role alone: the hint explains why an option is
      // unpickable, which a picked role by definition wasn't.
      selectedContent: (
        <RoleOptionLabel predefined={role.predefined} label={label} />
      ),
    };
  });

  // Assignments that may hold several roles get the grouped picker, which
  // also offers the fixed roles.
  if (multiple && mode === "assignment") {
    return (
      <RolePicker
        placeholder={placeholder}
        value={value}
        onValueChange={onValueChange}
        minSelected={allowEmpty ? 0 : 1}
        maxBadgeDisplay={maxBadgeDisplay}
        restrictToGrantable={restrictToGrantable}
        id={id}
        ariaLabel={ariaLabel ?? "Roles"}
        data-testid={testId}
        className={className}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid}
        disabled={disabled}
      />
    );
  }

  return (
    <SearchableSelect
      value={value ?? ""}
      onValueChange={(role) => onValueChange?.(role)}
      id={id}
      ariaLabel={ariaLabel ?? (mode === "filter" ? "Filter by role" : "Role")}
      aria-describedby={ariaDescribedBy}
      aria-invalid={ariaInvalid}
      data-testid={testId}
      className={
        className ??
        (mode === "filter"
          ? filterControlClass({ active: value !== allOptionValue })
          : undefined)
      }
      disabled={disabled || isPending}
      placeholder={isPending ? "Loading roles…" : placeholder}
      searchPlaceholder="Search roles..."
      contentClassName="min-w-[min(28rem,calc(100vw-2rem))]"
      emptyMessage="No matching roles found."
      pinnedItems={
        mode === "filter"
          ? [{ value: allOptionValue, label: "All roles" }]
          : undefined
      }
      items={items}
    />
  );
}
