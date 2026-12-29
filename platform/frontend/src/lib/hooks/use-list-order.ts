"use client";

import { useEffect } from "react";

/**
 * Stepping through a list from a record's page (the kit `RecordStepper`).
 *
 * The list page remembers the order it shows: its filters, total, and the
 * ids at their places. A record opened from it finds its place and links to
 * its neighbours; at the edge of what is known, `useWindow` fetches the ids
 * around it with the same filters. A list that loads every row at once
 * (model pools) remembers all its ids from offset 0 and needs no window.
 *
 * Kept in memory, not in browser storage: nothing about a list is written to
 * disk, and a reload forgets the order (the stepper then doesn't show).
 * Each list has its own memory, keyed by `list`.
 */

/** Fetches `limit` ids from `offset` of the list with these filters. */
export type ListWindowHook<Filters> = (args: {
  filters: Filters;
  offset: number;
  limit: number;
  enabled: boolean;
}) => { ids: string[] | undefined; total: number | undefined };

type ListOrder = {
  filters: unknown;
  total: number;
  /** Ids by their place in the filtered list, from 0. */
  ids: Record<number, string>;
};

const remembered = new Map<string, ListOrder>();

/** For the list page: remember the order it shows now. */
export function useRememberListOrder<Filters>({
  list,
  filters,
  offset,
  ids,
  total,
  ready,
}: {
  /** The list's name, shared with its record page: "virtual-keys". */
  list: string;
  filters: Filters;
  /** Where `ids` start in the whole filtered list. */
  offset: number;
  ids: string[];
  total: number;
  /** False while the rows are loading. */
  ready: boolean;
}) {
  const filtersJson = JSON.stringify(filters ?? null);
  const idsJson = JSON.stringify(ids);
  useEffect(() => {
    if (!ready) return;
    const byPlace: Record<number, string> = {};
    (JSON.parse(idsJson) as string[]).forEach((id, index) => {
      byPlace[offset + index] = id;
    });
    remembered.set(list, {
      filters: JSON.parse(filtersJson),
      total,
      ids: byPlace,
    });
  }, [list, filtersJson, idsJson, offset, total, ready]);
}

/**
 * For the record page: where `id` sits in the list it was opened from, and
 * the links to the records before and after it, for `RecordStepper`. Null
 * when the record wasn't opened from the list.
 */
export function useListNeighbours<Filters>({
  list,
  id,
  href,
  useWindow = useNoWindow,
}: {
  list: string;
  id: string | undefined;
  /** The record page's address for an id. */
  href: (id: string) => string;
  /**
   * A hook that fetches ids around a place; leave out for a list that
   * remembers every id. Pass the same function on every render.
   */
  useWindow?: ListWindowHook<Filters>;
}) {
  const order = id ? (remembered.get(list) ?? null) : null;
  const place = order && id ? placeOf(order, id) : -1;
  const found = order !== null && place >= 0;
  const start = Math.max(0, place - 1);
  const nearby = useWindow({
    filters: (order?.filters ?? {}) as Filters,
    offset: start,
    limit: 3,
    enabled: found,
  });

  const fetched = nearby.ids;
  const fetchedJson = fetched ? JSON.stringify(fetched) : null;
  const total = nearby.total ?? order?.total ?? 0;
  useEffect(() => {
    const latest = remembered.get(list);
    if (!fetchedJson || !latest) return;
    const ids = { ...latest.ids };
    (JSON.parse(fetchedJson) as string[]).forEach((each, index) => {
      ids[start + index] = each;
    });
    remembered.set(list, { ...latest, total, ids });
  }, [list, fetchedJson, start, total]);

  if (!order || !found) return null;
  const at = (index: number) => {
    const known = fetched?.[index - start] ?? order.ids[index];
    return known ? href(known) : null;
  };
  return {
    position: place + 1,
    total,
    previousHref: place > 0 ? at(place - 1) : null,
    nextHref: place + 1 < total ? at(place + 1) : null,
  };
}

/** Forgets every remembered list; for tests. */
export function forgetListOrders() {
  remembered.clear();
}

function useNoWindow() {
  return { ids: undefined, total: undefined };
}

function placeOf(order: ListOrder, id: string) {
  for (const [place, candidate] of Object.entries(order.ids)) {
    if (candidate === id) return Number(place);
  }
  return -1;
}
