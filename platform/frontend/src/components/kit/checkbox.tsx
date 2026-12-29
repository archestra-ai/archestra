"use client";

import * as CheckboxPrimitive from "@radix-ui/react-checkbox";
import { CheckIcon, MinusIcon } from "lucide-react";
import * as React from "react";

import { Label } from "@/components/kit/field";
import { cn } from "@/lib/utils/tailwind";

/**
 * The kit's checkbox: checked, unchecked or indeterminate
 * (`checked="indeterminate"`).
 *
 * Pass `label` for the common box-plus-text row; the label is wired to the
 * box and 8px from it. Without one, give the box an `aria-label`. The look is
 * the app's current checkbox for now.
 */
type CheckboxProps = React.ComponentProps<typeof CheckboxPrimitive.Root> & {
  /** Text beside the box; clicking it toggles the box. */
  label?: React.ReactNode;
};

function Checkbox({ className, label, id: idProp, ...props }: CheckboxProps) {
  const generatedId = React.useId();
  const id = idProp ?? generatedId;
  const box = (
    <CheckboxPrimitive.Root
      data-kit
      data-slot="checkbox"
      id={id}
      className={cn(
        "peer group size-4 shrink-0 rounded-[4px] border border-input shadow-xs transition-shadow outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 data-[state=checked]:border-selected data-[state=checked]:bg-selected data-[state=checked]:text-selected-foreground data-[state=indeterminate]:border-primary data-[state=indeterminate]:bg-primary data-[state=indeterminate]:text-primary-foreground dark:bg-input/30 dark:aria-invalid:ring-destructive/40 dark:data-[state=checked]:bg-selected dark:data-[state=indeterminate]:bg-primary",
        className,
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator
        data-kit
        data-slot="checkbox-indicator"
        className="grid place-content-center text-current transition-none"
      >
        <CheckIcon className="size-3.5 group-data-[state=indeterminate]:hidden" />
        <MinusIcon className="hidden size-3.5 group-data-[state=indeterminate]:block" />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );

  if (label == null) return box;
  return (
    <div data-kit data-slot="checkbox-row" className="flex items-center gap-2">
      {box}
      <Label htmlFor={id}>{label}</Label>
    </div>
  );
}

export { Checkbox, type CheckboxProps };
