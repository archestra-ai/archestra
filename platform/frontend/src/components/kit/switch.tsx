"use client";

import * as SwitchPrimitive from "@radix-ui/react-switch";
import * as React from "react";

import { Label } from "@/components/kit/field";
import { cn } from "@/lib/utils/tailwind";

/**
 * The kit's on/off switch, for a setting that applies as soon as it flips.
 *
 * Pass `label` for the common switch-plus-text row; the label is wired to the
 * switch and 8px from it. Without one, give the switch an `aria-label` or an
 * `id` a separate label points at. The look is the app's current switch for
 * now.
 */
type SwitchProps = React.ComponentProps<typeof SwitchPrimitive.Root> & {
  /** Text beside the switch; clicking it flips the switch. */
  label?: React.ReactNode;
};

function Switch({ className, label, id: idProp, ...props }: SwitchProps) {
  const generatedId = React.useId();
  const id = idProp ?? generatedId;
  const control = (
    <SwitchPrimitive.Root
      data-kit
      data-slot="switch"
      id={id}
      className={cn(
        "peer inline-flex h-[1.15rem] w-8 shrink-0 items-center rounded-full border border-transparent shadow-xs transition-all outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-selected data-[state=unchecked]:bg-input dark:data-[state=unchecked]:bg-input/80",
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-kit
        data-slot="switch-thumb"
        className="pointer-events-none block size-4 rounded-full bg-background ring-0 transition-transform data-[state=checked]:translate-x-[calc(100%-2px)] data-[state=unchecked]:translate-x-0 dark:data-[state=checked]:bg-selected-foreground dark:data-[state=unchecked]:bg-foreground"
      />
    </SwitchPrimitive.Root>
  );

  if (label == null) return control;
  return (
    <div data-kit data-slot="switch-row" className="flex items-center gap-2">
      {control}
      <Label htmlFor={id}>{label}</Label>
    </div>
  );
}

export { Switch, type SwitchProps };
