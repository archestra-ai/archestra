import type { ReactNode } from "react";
import { cn } from "@/lib/utils/tailwind";

/**
 * A fact about a record in its page header: an icon and a few words ("You",
 * "Never used"). A fact the reader can change is a `Button` with
 * `CHIP_BUTTON_CLASS` instead, so both read as one row.
 */
export function Chip({
  icon,
  children,
  tone = "default",
}: {
  icon?: ReactNode;
  children: ReactNode;
  tone?: "default" | "destructive";
}) {
  return (
    <span
      className={cn(
        "inline-flex h-7 items-center gap-1.5 rounded-md border bg-card px-2.5 text-xs text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0",
        tone === "destructive" &&
          "border-destructive/40 font-medium text-destructive",
      )}
    >
      {icon}
      {children}
    </span>
  );
}

/**
 * Classes for a `Button size="xs" variant="outline"` that sits in the chip row
 * and opens a picker: Owner, Expires. Colour and weight only; the size comes
 * from the button's own `size`.
 */
export const CHIP_BUTTON_CLASS =
  "bg-card font-normal text-muted-foreground hover:text-foreground [&_svg]:size-3.5";
