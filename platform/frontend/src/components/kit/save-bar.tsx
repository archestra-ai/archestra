"use client";

import { Loader2 } from "lucide-react";
import { useEffect, useRef } from "react";
import { Button } from "@/components/kit/button";
import Link from "@/components/link";

/**
 * The one Save on a record's page. It is not there until something changed;
 * then it sticks to the bottom of the page and names what changed ("2 unsaved
 * changes  Name, Budget"). When the changes cannot be saved yet it says why
 * instead. Undoing every change makes it go away again. While it shows,
 * Enter in one of the page's text fields saves.
 *
 * On a New page it is the same bar, always there, with the create action and
 * Cancel in place of Save and Discard.
 */
export function SaveBar({
  changes = [],
  create,
  problem,
  saving,
  onDiscard,
  onSave,
}: {
  /** The names of the sections that differ from what is saved. */
  changes?: string[];
  /** On a New page: the create button's label and where Cancel goes. */
  create?: { label: string; cancelHref: string };
  /** Why Save cannot go through yet, in place of the list. */
  problem?: string | null;
  saving?: boolean;
  onDiscard?: () => void;
  onSave: () => void;
}) {
  const visible = !!create || changes.length > 0;
  const canSave = visible && !saving && !problem;
  // The latest onSave, so the listener needn't be re-added on every render.
  const save = useRef(onSave);
  save.current = onSave;

  useEffect(() => {
    if (!canSave) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.isComposing || event.defaultPrevented)
        return;
      if (!savesOnEnter(event.target)) return;
      event.preventDefault();
      save.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [canSave]);

  if (!visible) return null;
  const count =
    changes.length === 1
      ? "1 unsaved change"
      : `${changes.length} unsaved changes`;
  return (
    <div className="sticky bottom-4 z-10 mt-12 flex items-center gap-2 rounded-lg border bg-popover py-2 pr-2 pl-4 text-popover-foreground shadow-lg">
      <output className="block min-w-0 flex-1 truncate text-sm">
        {!create && (
          <span className="mr-2 font-medium text-strong">{count}</span>
        )}
        {problem ? (
          <span className="text-danger">{problem}</span>
        ) : (
          !create && (
            <span className="text-muted-foreground">{changes.join(", ")}</span>
          )
        )}
      </output>
      {create ? (
        <Button variant="ghost" asChild>
          <Link href={create.cancelHref}>Cancel</Link>
        </Button>
      ) : (
        <Button
          variant="ghost"
          type="button"
          onClick={onDiscard}
          disabled={saving}
        >
          Discard
        </Button>
      )}
      <Button
        variant="primary"
        type="button"
        onClick={onSave}
        disabled={saving || !!problem}
      >
        {saving && <Loader2 className="animate-spin" />}
        <span>{create?.label ?? "Save"}</span>
      </Button>
    </div>
  );
}

/**
 * Whether Enter at this spot should save the page. It does, except where
 * Enter already means something:
 * - inside an open dialog, menu or picker (Enter picks or submits there);
 * - in a textarea or rich text (Enter is a new line);
 * - on a button, link, checkbox or switch (Enter presses it).
 * A closed picker's trigger (`role=combobox`) saves, since Space and the
 * arrow keys still open it; that is where focus lands after a pick.
 */
function savesOnEnter(target: EventTarget | null) {
  if (!(target instanceof Element)) return true;
  if (
    target.closest(
      "[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[cmdk-root],[data-radix-popper-content-wrapper]",
    )
  )
    return false;
  if (target instanceof HTMLTextAreaElement) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return false;
  if (target.getAttribute("role") === "combobox")
    return target.getAttribute("aria-expanded") !== "true";
  if (target instanceof HTMLInputElement)
    return [
      "text",
      "search",
      "email",
      "url",
      "number",
      "tel",
      "password",
    ].includes(target.type);
  return !target.closest(
    "button,a[href],select,summary,[role=button],[role=link],[role=checkbox],[role=switch],[role=radio],[role=tab],[role=menuitem],[role=option]",
  );
}
