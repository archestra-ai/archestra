import { cva, type VariantProps } from "class-variance-authority";
import { X } from "lucide-react";
import type * as React from "react";

import { Button } from "@/components/kit/button";
import { cn } from "@/lib/utils/tailwind";

/**
 * The kit's one chip: a fact in a few words, with an optional icon. It
 * replaces the app's badge and the page header's chips.
 *
 * Tones. `neutral` is the header chip's look (card fill, border, muted
 * text) and the badge's muted outline ("Optional"). `muted` is the badge's
 * filled secondary look, for tags and counts. `destructive` is a fact that
 * needs attention, such as an expiry in the past. `success`, `warning` and
 * `info` are statuses ("Active", "Cooling down", "Evaluating"): they always
 * carry words, never colour alone. Statuses and `muted` have no border; a
 * border is for what can be pressed. A status describes its row, so it sits
 * beside the row's name, never in the column of the row's buttons.
 *
 * `dot` puts a 6px status dot before the words, in the tone's colour;
 * `dot="hollow"` is a ring, for something switched off ("Off").
 *
 * Two heights, text 12px in both: `sm` 24px for facts beside a title or in a
 * row, `md` 32px for chips that sit beside `md` buttons, such as a list's
 * active filters.
 *
 * `onClick` makes the chip's body a button (a filter chip that reopens its
 * filter); `remove` adds a × after it, behind a border. A picker trigger
 * that should read as a chip takes `chipVariants()` as its class.
 */
const chipVariants = cva(
  "inline-flex max-w-full min-w-0 shrink-0 items-center rounded-md border text-xs font-normal whitespace-nowrap [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      tone: {
        neutral: "bg-card text-muted-foreground",
        muted: "border-transparent bg-secondary text-secondary-foreground",
        // Statuses are a tinted fill, never an outline: a border reads as a
        // button.
        destructive:
          "border-transparent bg-destructive/10 font-medium text-destructive",
        success: "border-transparent bg-success-bg text-success",
        warning:
          "border-transparent bg-warning-bg text-warning [&_[data-slot=chip-dot]]:text-warning-icon",
        info: "border-transparent bg-info-bg text-info",
      },
      size: {
        sm: "h-6 [&_svg:not([class*='size-'])]:size-3.5",
        md: "h-8 [&_svg:not([class*='size-'])]:size-4",
      },
    },
    defaultVariants: { tone: "neutral", size: "sm" },
  },
);

/**
 * For a picker trigger that should read as a small chip (the owner and expiry
 * pickers under a title): the chip's surface, padding and icon size.
 */
const CHIP_TRIGGER_CLASS = cn(
  chipVariants(),
  "gap-1 px-2 shadow-none has-[>svg]:px-2",
);

// The button's own padding drops when it holds an icon; a chip's does not.
const BODY_CLASS = {
  sm: "gap-1 px-2 has-[>svg]:px-2",
  md: "gap-2 px-3 has-[>svg]:px-3",
} as const;

const REMOVE_WIDTH = { sm: "w-6", md: "w-8" } as const;

type ChipProps = Omit<React.ComponentProps<"span">, "onClick" | "children"> &
  VariantProps<typeof chipVariants> & {
    /** A leading icon, such as a lucide icon with `aria-hidden`. */
    icon?: React.ReactNode;
    /** A status dot before the words; "hollow" for off. */
    dot?: boolean | "hollow";
    children: React.ReactNode;
    /** Makes the chip's body a button. */
    onClick?: () => void;
    /** Adds a × that removes the chip. `label` names it for screen readers. */
    remove?: { label: string; onClick: () => void };
  };

function Chip({
  tone = "neutral",
  size = "sm",
  icon,
  dot,
  children,
  onClick,
  remove,
  className,
  ...props
}: ChipProps) {
  const resolvedSize = size ?? "sm";
  const content = (
    <>
      {dot && (
        <span
          aria-hidden
          data-kit
          data-slot="chip-dot"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            dot === "hollow" ? "border border-current" : "bg-current",
          )}
        />
      )}
      {icon}
      <span className="min-w-0 truncate">{children}</span>
    </>
  );

  return (
    <span
      data-kit
      data-slot="chip"
      data-tone={tone}
      data-size={resolvedSize}
      className={cn(chipVariants({ tone, size }), className)}
      {...props}
    >
      {onClick ? (
        <Button
          type="button"
          variant="ghost"
          onClick={onClick}
          className={cn(
            "h-full min-w-0 text-xs text-inherit",
            tone === "destructive" ? "font-medium" : "font-normal",
            BODY_CLASS[resolvedSize],
            remove && "rounded-r-none",
          )}
        >
          {content}
        </Button>
      ) : (
        <span
          className={cn(
            "inline-flex min-w-0 items-center",
            BODY_CLASS[resolvedSize],
          )}
        >
          {content}
        </span>
      )}
      {remove && (
        <Button
          type="button"
          variant="ghost"
          icon
          aria-label={remove.label}
          onClick={remove.onClick}
          className={cn(
            "h-full rounded-l-none border-l border-inherit text-inherit",
            REMOVE_WIDTH[resolvedSize],
          )}
        >
          <X aria-hidden />
        </Button>
      )}
    </span>
  );
}

export { CHIP_TRIGGER_CLASS, Chip, chipVariants, type ChipProps };
