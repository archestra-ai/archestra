"use client";

import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * The one Save on a record's page. It is not there until something changed;
 * then it sticks to the bottom of the page and names what changed ("2 unsaved
 * changes  Name, Budget"). When the changes cannot be saved yet it says why
 * instead. Undoing every change makes it go away again.
 */
export function SaveBar({
  changes,
  problem,
  saving,
  onDiscard,
  onSave,
}: {
  /** The names of the sections that differ from what is saved. */
  changes: string[];
  /** Why Save cannot go through yet, in place of the list. */
  problem?: string | null;
  saving?: boolean;
  onDiscard: () => void;
  onSave: () => void;
}) {
  if (changes.length === 0) return null;
  const count =
    changes.length === 1
      ? "1 unsaved change"
      : `${changes.length} unsaved changes`;
  return (
    <div className="sticky bottom-4 z-10 mt-10 flex items-center gap-2 rounded-lg bg-foreground py-2 pr-2 pl-4 text-background shadow-lg">
      <output className="block min-w-0 flex-1 truncate text-sm">
        <span className="mr-2 font-medium">{count}</span>
        {problem ? (
          <span className="text-red-300 dark:text-red-700">{problem}</span>
        ) : (
          <span className="opacity-60">{changes.join(", ")}</span>
        )}
      </output>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="text-background hover:bg-background/10 hover:text-background"
        onClick={onDiscard}
        disabled={saving}
      >
        Discard
      </Button>
      <Button
        type="button"
        size="sm"
        className="bg-background text-foreground hover:bg-background/90"
        onClick={onSave}
        disabled={saving || !!problem}
      >
        {saving && <Loader2 className="animate-spin" />}
        <span>Save</span>
      </Button>
    </div>
  );
}
