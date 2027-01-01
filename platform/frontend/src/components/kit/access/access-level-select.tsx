// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import type { ResourcePromotion } from "@archestra/shared";
import { Crown, Megaphone } from "lucide-react";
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
 * "Make owner"; `promotion` opens the choice to suggest or require it.
 */
export function AccessLevelSelect({
  value,
  options,
  onValueChange,
  ariaLabel,
  disabled,
  custom,
  action,
  promotion,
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
  /** Whether the recipients are suggested or required to have the object. */
  promotion?: {
    recipient: string;
    value: ResourcePromotion | undefined;
    /** The levels the viewer may not raise it to. */
    disabled: readonly ResourcePromotion[];
    onChange: (value: ResourcePromotion | undefined) => void;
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
      action={
        promotion
          ? {
              label: "Promote",
              icon: <Megaphone />,
              step: {
                title: `Promote to ${promotion.recipient}`,
                value: promotion.value ?? NOT_PROMOTED,
                options: PROMOTION_OPTIONS.map((option) =>
                  promotion.disabled.some((level) => level === option.value)
                    ? {
                        ...option,
                        disabled: true,
                        description: "Needs Full access to all of them",
                      }
                    : option,
                ),
                onValueChange: (next) =>
                  promotion.onChange(
                    next === "suggested" || next === "required"
                      ? next
                      : undefined,
                  ),
              },
            }
          : action && { ...action, icon: <Crown /> }
      }
      className={cn(
        "w-auto max-w-full min-w-32 border-transparent bg-transparent px-2 shadow-none hover:bg-muted dark:bg-transparent",
        ROW_SELECT_CLASS,
      )}
    />
  );
}

// ===

const NOT_PROMOTED = "none";

const PROMOTION_OPTIONS = [
  {
    value: NOT_PROMOTED,
    label: "Don't promote",
    description: "They find it in the registry",
  },
  {
    value: "suggested",
    label: "Suggest",
    description: "Shows as new, they add or dismiss it",
  },
  {
    value: "required",
    label: "Require",
    description: "Added for them, they can't remove it",
  },
];
