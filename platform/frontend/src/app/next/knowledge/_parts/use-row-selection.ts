"use client";

import { useRef, useState } from "react";

/**
 * The ticked rows of a paged list, as the old tables kept them: a click
 * toggles one row, Shift-click toggles every row between it and the last one
 * clicked, and "Select all N" (`selectAllMatching`) stands for every row the
 * filters match, until the filters change (`signature`) or a box is
 * unticked.
 */
export function useRowSelection({
  ids,
  signature,
}: {
  /** The rows on this page that can be selected, in the order shown. */
  ids: string[];
  /** The list's filters; a change drops "all matching". */
  signature: string;
}) {
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [allMatchingFor, setAllMatchingFor] = useState<string | null>(null);
  const anchor = useRef<string | null>(null);
  const shift = useRef(false);
  const allMatching = allMatchingFor === signature;

  const isChecked = (id: string) => allMatching || !!selected[id];
  const checkedIds = allMatching ? ids : ids.filter((id) => selected[id]);
  const pageFullySelected = ids.length > 0 && ids.every((id) => isChecked(id));
  const pageSomeSelected = ids.some((id) => isChecked(id));

  const leaveAllMatching = () => {
    if (!allMatching) return selected;
    setAllMatchingFor(null);
    return Object.fromEntries(ids.map((id) => [id, true]));
  };

  return {
    /** Row ids ticked on this page. */
    checkedIds,
    /** Every row the filters match is selected, not only this page's. */
    allMatching,
    anySelected: checkedIds.length > 0,
    pageFullySelected,
    pageSomeSelected,
    isChecked,
    /** Call from the box's capture phase: whether Shift is held. */
    setShift: (held: boolean) => {
      shift.current = held;
    },
    check: (id: string, on: boolean) => {
      const base = leaveAllMatching();
      const from = anchor.current === null ? -1 : ids.indexOf(anchor.current);
      const to = ids.indexOf(id);
      const next = { ...base };
      if (shift.current && from >= 0 && to >= 0) {
        const [start, end] = from < to ? [from, to] : [to, from];
        for (const each of ids.slice(start, end + 1)) next[each] = on;
      } else {
        next[id] = on;
      }
      setSelected(next);
      anchor.current = id;
      shift.current = false;
    },
    checkPage: (on: boolean) => {
      const base = leaveAllMatching();
      setSelected({
        ...base,
        ...Object.fromEntries(ids.map((id) => [id, on])),
      });
    },
    selectAllMatching: () => setAllMatchingFor(signature),
    clear: () => {
      setSelected({});
      setAllMatchingFor(null);
      anchor.current = null;
    },
  };
}
