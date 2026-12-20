import type React from "react";

/** The page of a list the table shows, and the way to another. */
export type PageProps = {
  pageIndex: number;
  pageSize: number;
  onChange: (next: { pageIndex: number; pageSize: number }) => void;
};

/**
 * A click on the row opens it, unless it came from a control inside the
 * row, a modifier asks for a new tab, or text is being selected.
 */
export function opensRow(event: React.MouseEvent) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return false;
  const target = event.target as HTMLElement | null;
  if (target?.closest("a,button,input,label,[role=menuitem],[role=checkbox]"))
    return false;
  const selection = window.getSelection();
  return !selection || selection.isCollapsed;
}
