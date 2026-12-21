import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";

import { cn } from "@/lib/utils/tailwind";

/**
 * The kit's one button. Four variants, three sizes, icon-only as a prop.
 *
 * The look is the app's current button for now; the edge (top border, sheen,
 * bottom border, shadow) and motion come later, here and nowhere else.
 * Spacing stays on the scale: 4, 8, 12, 16, 24px.
 *
 * `aria-disabled` renders the disabled look without the disabled behaviour:
 * the control keeps pointer events (so it can trigger its own tooltip) and
 * stays focusable. Each variant restates its resting look under
 * `aria-disabled:hover:` to cancel its own hover rule.
 */
const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-2 rounded-md text-sm font-medium whitespace-nowrap transition-all outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        primary:
          "bg-primary text-primary-foreground hover:bg-primary-hover aria-disabled:hover:bg-primary",
        secondary:
          "border bg-background hover:bg-accent hover:text-accent-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50 aria-disabled:hover:bg-background aria-disabled:hover:text-inherit dark:aria-disabled:hover:bg-input/30",
        ghost:
          "hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/50 aria-disabled:hover:bg-transparent aria-disabled:hover:text-inherit",
        destructive:
          "bg-destructive text-destructive-foreground hover:bg-destructive/90 aria-disabled:hover:bg-destructive",
      },
      // sm 28px: dense controls inside content (rows, cells, chips).
      // md 32px: everything else — page bars, sections, toolbars, dialogs.
      // lg 40px: rare standalone actions (sign-in, wizards).
      size: {
        sm: "h-7 px-2 text-xs",
        md: "h-8 px-3 has-[>svg]:px-2",
        lg: "h-10 px-4",
      },
      icon: { true: "px-0" },
    },
    compoundVariants: [
      { icon: true, size: "sm", class: "w-7" },
      { icon: true, size: "md", class: "w-8" },
      { icon: true, size: "lg", class: "w-10" },
    ],
    defaultVariants: { variant: "secondary", size: "md", icon: false },
  },
);

type ButtonProps = React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    /** Render the single child (a link, a menu trigger) with button styles. */
    asChild?: boolean;
  };

function Button({
  className,
  variant = "secondary",
  size = "md",
  icon = false,
  asChild = false,
  ...props
}: ButtonProps) {
  const Comp = asChild ? Slot : "button";
  return (
    <Comp
      data-kit
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, icon }), className)}
      {...props}
    />
  );
}

/**
 * A bare `<button>` with no look of its own, for surfaces that are buttons
 * but don't read as one: a whole choice card, a tile, a "?" glyph. Anything
 * that looks like a button (a label, an icon in a box) is a `Button`.
 * Defaults `type` to "button", so it never submits a form by accident.
 */
function PlainButton({
  type = "button",
  ...props
}: React.ComponentProps<"button">) {
  // oxlint-disable-next-line archestra/no-raw-button, react/button-has-type -- the kit's one bare button; `type` defaults to "button"
  return <button type={type} {...props} />;
}

export { Button, buttonVariants, PlainButton, type ButtonProps };
