import { LoaderCircle } from "lucide-react";
import type * as React from "react";

import { cn } from "@/lib/utils/tailwind";

/**
 * A placeholder in the shape of what is loading: give it the size of the
 * text or block it stands for (`h-4 w-32`, `h-12 w-full`). A slow pulse in
 * the tile colour; still when motion is off. Hidden from screen readers:
 * mark the region that is loading `aria-busy` instead.
 */
function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      aria-hidden
      data-kit
      data-slot="skeleton"
      className={cn(
        "animate-pulse rounded-md bg-muted motion-reduce:animate-none",
        className,
      )}
      {...props}
    />
  );
}

/**
 * A spinning circle for work in progress that has no shape yet (scanning a
 * repository, generating a command). `label` is read to screen readers;
 * leave it out when the words beside the spinner already say it.
 */
function Spinner({ className, label }: { className?: string; label?: string }) {
  return (
    <span
      data-kit
      data-slot="spinner"
      role={label ? "status" : undefined}
      className="inline-flex shrink-0"
    >
      <LoaderCircle
        aria-hidden
        className={cn(
          "size-4 animate-spin text-muted-foreground motion-reduce:animate-none",
          className,
        )}
      />
      {label && <span className="sr-only">{label}</span>}
    </span>
  );
}

export { Skeleton, Spinner };
