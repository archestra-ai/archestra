"use client";

import * as AvatarPrimitive from "@radix-ui/react-avatar";
import type * as React from "react";

import { cn } from "@/lib/utils/tailwind";

/**
 * A picture of a person or an owner (a GitHub account), round, on the tile
 * colour. While the picture loads, or if it fails, `fallback` shows: an
 * icon, or initials in 12px. `sm` 20px for rows and chips, `md` 32px.
 */
function Avatar({
  src,
  alt,
  fallback,
  size = "md",
  className,
}: {
  src?: string | null;
  /** Who it is; empty when a name beside it already says. */
  alt: string;
  fallback: React.ReactNode;
  size?: "sm" | "md";
  className?: string;
}) {
  return (
    <AvatarPrimitive.Root
      data-kit
      data-slot="avatar"
      className={cn(
        "relative flex shrink-0 overflow-hidden rounded-full bg-muted",
        size === "sm" ? "size-5" : "size-8",
        className,
      )}
    >
      {src && (
        <AvatarPrimitive.Image
          src={src}
          alt={alt}
          className="aspect-square size-full object-cover"
        />
      )}
      <AvatarPrimitive.Fallback
        className={cn(
          "flex size-full items-center justify-center text-xs text-muted-foreground",
          size === "sm"
            ? "[&_svg:not([class*='size-'])]:size-3"
            : "[&_svg:not([class*='size-'])]:size-4",
        )}
      >
        {fallback}
      </AvatarPrimitive.Fallback>
    </AvatarPrimitive.Root>
  );
}

export { Avatar };
