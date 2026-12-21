"use client";

import { getThemeItemById } from "@archestra/shared";
import { Check } from "lucide-react";
import { useState } from "react";
import { Button, PlainButton } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { cn } from "@/lib/utils/tailwind";
import { themes } from "@/themes";

/**
 * The organization's color theme: eight palettes (the chosen one among
 * them), each drawn in its own colors, and the rest one click away. The
 * redesigned pages keep their own colors, so the theme shows on the other
 * pages once saved.
 */
export function ThemePalettes({
  value,
  disabled,
  onChange,
}: {
  value: string | null;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const selected = value ?? DEFAULT_PALETTE;
  const featured = new Set(
    [...new Set([selected, ...FEATURED_PALETTES])].slice(0, 8),
  );
  const shown = showAll
    ? themes
    : themes.filter((theme) => featured.has(theme.id));
  return (
    <Card className="space-y-4">
      <div
        role="radiogroup"
        aria-label="Color theme"
        className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,160px),1fr))] gap-2"
      >
        {shown.map((theme) => {
          const colors = getThemeItemById(theme.id)?.cssVars.light;
          const active = theme.id === selected;
          return (
            <PlainButton
              key={theme.id}
              role="radio"
              aria-checked={active}
              disabled={disabled}
              onClick={() => onChange(theme.id)}
              className={cn(
                "min-w-0 rounded-md border p-2 text-left transition-colors hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-50",
                active && "border-ring bg-muted",
              )}
            >
              <span
                aria-hidden
                className="mb-2 flex h-4 overflow-hidden rounded-sm"
              >
                {SWATCH_COLORS.map((key) => (
                  <span
                    key={key}
                    className="flex-1"
                    style={{ backgroundColor: colors?.[key] }}
                  />
                ))}
              </span>
              <span className="flex min-w-0 items-center justify-between gap-1 text-xs">
                <span className="truncate">{theme.name}</span>
                {active && (
                  <Check aria-hidden className="size-3 shrink-0 text-info" />
                )}
              </span>
            </PlainButton>
          );
        })}
      </div>
      <Button
        type="button"
        variant="ghost"
        aria-expanded={showAll}
        onClick={() => setShowAll(!showAll)}
      >
        {showAll ? "Show fewer" : `Show all ${themes.length}`}
      </Button>
    </Card>
  );
}

// === Internal helpers

const DEFAULT_PALETTE = "caffeine";

const FEATURED_PALETTES = [
  "caffeine",
  "modern-minimal",
  "claude",
  "mono",
  "nature",
  "tangerine",
  "catppuccin",
  "amber-minimal",
];

const SWATCH_COLORS = [
  "primary",
  "accent",
  "secondary",
  "background",
  "foreground",
];
