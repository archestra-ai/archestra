// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import { Select } from "@/components/kit/select";
import { useRolePicker } from "@/components/ui/use-role-picker";

/**
 * The role picker on `/next` pages: the kit's select over the same catalog
 * the old picker offers (preset roles, custom roles, then the granular roles
 * by area), with the same rules. A role that grants something you don't hold
 * stays listed, greyed, with the reason; the last role of an assignment can't
 * be taken away (`minSelected`): unticking it does nothing.
 *
 * Roles are stored comma-separated, so the value is that string.
 */
export function KitRoleSelect({
  value,
  onValueChange,
  minSelected = 1,
  id,
  disabled,
  "aria-label": ariaLabel = "Roles",
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
}: {
  value: string;
  onValueChange: (value: string) => void;
  /** Fewest roles the assignment may hold; 0 lets it be emptied. */
  minSelected?: number;
  id?: string;
  disabled?: boolean;
  "aria-label"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
}) {
  const picker = useRolePicker({
    value,
    onValueChange,
    minSelected,
    disabled,
  });
  const options = picker.groups.flatMap((group) =>
    group.options.map((option) => {
      const missing = picker.isLocked(option) ? picker.missingFor(option) : [];
      return {
        value: option.value,
        label: option.label,
        group: group.name,
        description:
          missing.length > 0
            ? `Grants permissions you don't hold: ${missing.slice(0, 2).join(", ")}${missing.length > 2 ? ` and ${missing.length - 2} more` : ""}`
            : option.description || undefined,
        keywords: [option.value, group.name],
        disabled: missing.length > 0,
      };
    }),
  );
  return (
    <Select
      multiple
      id={id}
      options={options}
      value={picker.selected}
      onValueChange={(next) => {
        if (next.length < minSelected) return;
        onValueChange(next.join(","));
      }}
      valueLabel={
        picker.selected.length > 0
          ? picker.selected.map(picker.labelFor).join(", ")
          : undefined
      }
      placeholder={picker.isPending ? "Loading roles…" : "Choose roles"}
      searchPlaceholder="Search roles"
      emptyMessage="No matching roles."
      loading={picker.isPending}
      disabled={disabled}
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      aria-invalid={ariaInvalid}
    />
  );
}
