import type * as React from "react";

import { cn } from "@/lib/utils/tailwind";

/**
 * A key in a shortcut hint: `<Kbd>⌘</Kbd><Kbd>Enter</Kbd>`. 20px tall,
 * 12px text, on the tile colour with a border.
 */
function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      data-kit
      data-slot="kbd"
      className={cn(
        "inline-flex h-5 min-w-5 items-center justify-center rounded-sm border bg-muted px-1 font-sans text-xs text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

export { Kbd };
