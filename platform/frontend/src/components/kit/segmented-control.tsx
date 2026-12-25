"use client";

import * as RadioGroupPrimitive from "@radix-ui/react-radio-group";

import { cn } from "@/lib/utils/tailwind";

type SegmentedOption<T extends string> = {
  value: T;
  label: string;
  /** A longer name for screen readers, when the label is short. */
  ariaLabel?: string;
  disabled?: boolean;
};

/**
 * One of a few choices, side by side: a budget mode, All or Manual, a
 * figures view. Radio semantics: arrows move between options, the choice
 * takes effect at once. For more than four options, or long labels, use a
 * `Select`.
 *
 * The track is muted; the chosen option is a white raised segment with
 * strong text. `sm` is 28px for a section's heading row, `md` 32px beside
 * other controls.
 */
function SegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  size = "md",
  disabled,
  className,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
}: {
  value: T;
  onValueChange: (value: T) => void;
  options: SegmentedOption<T>[];
  size?: "sm" | "md";
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
}) {
  return (
    <RadioGroupPrimitive.Root
      data-kit
      data-slot="segmented-control"
      value={value}
      onValueChange={(next) => onValueChange(next as T)}
      orientation="horizontal"
      disabled={disabled}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      className={cn(
        "inline-flex w-fit shrink-0 items-center gap-1 rounded-md bg-muted p-1",
        size === "sm" ? "h-7" : "h-8",
        className,
      )}
    >
      {options.map((option) => (
        <RadioGroupPrimitive.Item
          key={option.value}
          value={option.value}
          disabled={option.disabled}
          aria-label={option.ariaLabel}
          className={cn(
            "inline-flex h-full items-center justify-center rounded-sm font-medium whitespace-nowrap text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 data-[state=checked]:bg-card data-[state=checked]:text-strong data-[state=checked]:shadow-xs",
            size === "sm" ? "px-2 text-xs" : "px-3 text-sm",
          )}
        >
          {option.label}
        </RadioGroupPrimitive.Item>
      ))}
    </RadioGroupPrimitive.Root>
  );
}

export { SegmentedControl, type SegmentedOption };
