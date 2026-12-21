// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import {
  type archestraApiTypes,
  type PredefinedRoleName,
  roleDescriptions,
  roleDisplayNames,
} from "@archestra/shared";
import { useState } from "react";
import { Card } from "@/components/kit/card";
import { ChoiceCards } from "@/components/kit/choice-card";
import { Select } from "@/components/kit/select";
import {
  allPermissionRows,
  countGranted,
} from "@/components/roles/permission-list-model.ee";

type Role = archestraApiTypes.GetRolesResponses["200"]["data"][number];
type Mode = "blank" | "preset" | "custom";

/** No role to copy: the new role starts with nothing granted. */
export const BLANK_START = "blank";

/**
 * Where a new role's permissions start: nothing, a preset role, or a copy
 * of a custom role. Only the chosen branch shows its options. Granular roles
 * aren't offered: each is one slice of access, too small to start from.
 */
export function StartFrom({
  roles,
  value,
  onChange,
}: {
  roles: Role[];
  value: string;
  onChange: (value: string) => void;
}) {
  const presets = PRESET_ORDER.flatMap((key) => {
    const role = roles.find((entry) => entry.predefined && entry.role === key);
    return role ? [{ role, name: roleDisplayNames[key], key }] : [];
  });
  const customs = roles
    .filter((role) => !role.predefined)
    .sort((a, b) => a.name.localeCompare(b.name));
  const [opened, setOpened] = useState<Mode>("blank");
  const mode: Mode = presets.some((preset) => preset.role.id === value)
    ? "preset"
    : customs.some((role) => role.id === value)
      ? "custom"
      : opened;

  return (
    <Card className="space-y-4">
      <ChoiceCards
        aria-label="How to start"
        value={mode}
        onValueChange={(next) => {
          setOpened(next);
          // Member is the last preset: the least access, the safe default.
          if (next === "preset")
            onChange(presets.at(-1)?.role.id ?? BLANK_START);
          else onChange(BLANK_START);
        }}
        options={[
          { value: "blank", title: "Blank", description: "Nothing granted" },
          {
            value: "preset",
            title: "A preset",
            description: "Admin, Editor, Member and others",
            disabled: presets.length === 0,
          },
          {
            value: "custom",
            title: "A custom role",
            description:
              customs.length > 0
                ? `${customs.length} in this organization`
                : "None yet",
            disabled: customs.length === 0,
          },
        ]}
      />
      {mode === "preset" && (
        <ChoiceCards
          aria-label="Preset roles"
          value={value}
          onValueChange={onChange}
          options={presets.map(({ role, name, key }) => ({
            value: role.id,
            title: name,
            description: roleDescriptions[key],
            meta: `${countGranted(role.permission, allPermissionRows)} of ${TOTAL} permissions`,
          }))}
        />
      )}
      {mode === "custom" && (
        <Select
          aria-label="Custom role to copy"
          placeholder="Choose a role to copy"
          searchPlaceholder="Search custom roles"
          options={customs.map((role) => ({
            value: role.id,
            label: role.name,
            description: `${countGranted(role.permission, allPermissionRows)} of ${TOTAL} permissions${role.description ? `. ${role.description}` : ""}`,
          }))}
          value={customs.some((role) => role.id === value) ? value : null}
          onValueChange={onChange}
        />
      )}
    </Card>
  );
}

// === Internal helpers

const TOTAL = allPermissionRows.length;
const PRESET_ORDER = Object.keys(roleDisplayNames) as PredefinedRoleName[];
