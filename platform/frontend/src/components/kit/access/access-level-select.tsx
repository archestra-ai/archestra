// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import { Crown } from "lucide-react";
import {
  type PermissionLevelOption,
  permissionLevelIcon,
} from "@/components/kit/access/permission-levels";
import { ROW_SELECT_CLASS } from "@/components/kit/row-list";
import { Select } from "@/components/kit/select";
import { cn } from "@/lib/utils/tailwind";

/**
 * A grant row's level, drawn with the kit `Select`: it reads as plain text
 * ("Can use") until the row's section is pointed at, then shows its chevron.
 * Each level lists what it allows under its name. `custom` names a set of
 * actions no level matches, listed but not choosable, with the actions
 * spelled out under it. `action` is one command under the levels, such as
 * "Make owner".
 */
export function AccessLevelSelect({
  value,
  options,
  onValueChange,
  ariaLabel,
  disabled,
  custom,
  action,
}: {
  value: string;
  options: PermissionLevelOption[];
  onValueChange: (value: string) => void;
  ariaLabel: string;
  disabled?: boolean;
  custom?: { value: string; label: string; detail?: string };
  action?: {
    label: string;
    description: string;
    disabled?: boolean;
    onSelect: () => void;
  };
}) {
  const selected = options.find((option) => option.value === value);
  return (
    <Select
      aria-label={ariaLabel}
      disabled={disabled}
      value={value}
      wide
      valueLabel={
        <span className="truncate">{custom?.label ?? selected?.label}</span>
      }
      onValueChange={(next) => {
        if (next !== custom?.value) onValueChange(next);
      }}
      options={[
        ...options.map((option) => {
          const Icon = permissionLevelIcon(option);
          return {
            value: option.value,
            label: option.label,
            description: option.description,
            icon: <Icon />,
            disabled: option.disabled,
          };
        }),
        ...(custom
          ? [
              {
                value: custom.value,
                label: custom.label,
                description: custom.detail,
                disabled: true,
              },
            ]
          : []),
      ]}
      searchable={false}
      action={action && { ...action, icon: <Crown /> }}
      className={cn(
        "w-auto max-w-full min-w-32 border-transparent bg-transparent px-2 shadow-none hover:bg-muted dark:bg-transparent",
        ROW_SELECT_CLASS,
      )}
    />
  );
}
