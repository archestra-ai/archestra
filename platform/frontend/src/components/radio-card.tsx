"use client";

import type { ReactNode } from "react";
import { RadioGroupItem, radioCardClass } from "@/components/ui/radio-group";
import { cn } from "@/lib/utils/tailwind";

/**
 * One choice of a `RadioGroup`, drawn as a card: its title, and under it what
 * choosing it does. A choice that cannot be made says why in its detail.
 */
export function RadioCard({
  id,
  value,
  title,
  detail,
  disabled = false,
}: {
  /** Unique on the page: the title and the detail are named after it. */
  id: string;
  value: string;
  title: string;
  detail: ReactNode;
  disabled?: boolean;
}) {
  return (
    <label
      htmlFor={id}
      className={cn(
        radioCardClass(),
        "flex items-start gap-2.5 rounded-lg px-3 py-2.5",
        !disabled && "cursor-pointer",
      )}
    >
      <RadioGroupItem
        id={id}
        value={value}
        disabled={disabled}
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-detail`}
        className="mt-0.5"
      />
      <span className="min-w-0 flex-1">
        <span id={`${id}-title`} className="block text-sm font-medium">
          {title}
        </span>
        <span
          id={`${id}-detail`}
          className="mt-0.5 block text-xs text-muted-foreground"
        >
          {detail}
        </span>
      </span>
    </label>
  );
}
