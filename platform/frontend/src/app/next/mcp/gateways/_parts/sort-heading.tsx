"use client";

import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { Button } from "@/components/kit/button";
import type { SortDirection } from "@/components/kit/table";

/**
 * A sortable heading's button for a column whose `Th` holds more than the
 * heading: the Name column, which starts with the select-all box. It looks
 * and works like `Th`'s own `sort` button.
 */
export function SortHeading({
  label,
  direction,
  onSort,
}: {
  label: string;
  /** This column's sort, or null when the list is sorted by another. */
  direction: SortDirection | null;
  onSort: (direction: SortDirection) => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="-mx-2 gap-1 px-2 font-medium text-inherit"
      onClick={() => onSort(direction === "asc" ? "desc" : "asc")}
    >
      <span className="truncate">{label}</span>
      {direction === "asc" ? (
        <ArrowUp aria-hidden className="size-3.5" />
      ) : direction === "desc" ? (
        <ArrowDown aria-hidden className="size-3.5" />
      ) : (
        <ArrowUpDown aria-hidden className="size-3.5 opacity-50" />
      )}
    </Button>
  );
}
