"use client";

import type * as React from "react";

import { Button, type ButtonProps } from "@/components/kit/button";
import { cn } from "@/lib/utils/tailwind";

/**
 * What a list does with its selected rows, for a `FilterBar`'s `trailing`:
 * "3 selected", Clear, then the actions (`SelectionAction`s).
 *
 * `selectAllMatching` offers "Select all 240" once the whole page is
 * selected and more rows match than the page shows; once taken, the count
 * reads "All 240 selected".
 */
function SelectionBar({
  count,
  onClear,
  selectAllMatching,
  children,
}: {
  /** Rows selected on this page (or in all, once all matching are). */
  count: number;
  onClear: () => void;
  selectAllMatching?: {
    /** Every row the search and filters match. */
    total: number;
    /** All matching rows are selected, not just this page's. */
    active: boolean;
    /** Every row on this page is selected, so the offer makes sense. */
    pageFullySelected: boolean;
    onSelectAll: () => void;
  };
  children?: React.ReactNode;
}) {
  if (count === 0) return null;
  const all = selectAllMatching;
  return (
    <div
      data-kit
      data-slot="selection-bar"
      className="flex flex-wrap items-center gap-2"
    >
      <output className="text-sm whitespace-nowrap text-muted-foreground">
        {all?.active ? `All ${all.total} selected` : `${count} selected`}
      </output>
      {all && !all.active && all.pageFullySelected && all.total > count && (
        <Button type="button" variant="ghost" onClick={all.onSelectAll}>
          Select all {all.total}
        </Button>
      )}
      <Button type="button" variant="ghost" onClick={onClear}>
        Clear
      </Button>
      {children}
    </div>
  );
}

/**
 * One action on the selected rows. `destructive` draws it as a secondary
 * button in red, the quiet form for a removal that a confirm will ask about.
 */
function SelectionAction({
  destructive = false,
  className,
  ...props
}: Omit<ButtonProps, "variant"> & { destructive?: boolean }) {
  return (
    <Button
      type="button"
      variant="secondary"
      className={cn(
        destructive &&
          "border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive",
        className,
      )}
      {...props}
    />
  );
}

export { SelectionAction, SelectionBar };
