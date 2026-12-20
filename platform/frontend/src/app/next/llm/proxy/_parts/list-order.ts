"use client";

import { useEffect } from "react";

import { useAllVirtualApiKeys } from "@/lib/virtual-api-keys.query";

type ListFilters = Omit<
  NonNullable<Parameters<typeof useAllVirtualApiKeys>[0]>,
  "limit" | "offset" | "enabled" | "toastOnError" | "everyPage"
>;

type ListOrder = {
  filters: ListFilters;
  total: number;
  /** Key ids by their place in the filtered list, from 0. */
  ids: Record<number, string>;
};

const STORAGE_KEY = "next-llm-proxy-list-order";
const KEY_HREF = (id: string) => `/next/llm/proxy/virtual-keys/${id}`;

/**
 * The list page remembers the order it shows (its filters, total and the ids
 * on the current page), so a key opened from it can step to its neighbours.
 */
export function useRememberListOrder({
  filters,
  offset,
  ids,
  total,
  ready,
}: {
  filters: ListFilters;
  offset: number;
  ids: string[];
  total: number;
  ready: boolean;
}) {
  const filtersJson = JSON.stringify(filters);
  const idsJson = JSON.stringify(ids);
  useEffect(() => {
    if (!ready) return;
    const byPlace: Record<number, string> = {};
    (JSON.parse(idsJson) as string[]).forEach((id, index) => {
      byPlace[offset + index] = id;
    });
    write({ filters: JSON.parse(filtersJson), total, ids: byPlace });
  }, [filtersJson, idsJson, offset, total, ready]);
}

/**
 * Where this key sits in the list it was opened from, and the links to the
 * keys before and after it. Null when the key wasn't opened from the list.
 */
export function useListNeighbours(id: string | undefined) {
  const order = id ? read() : null;
  const place = order && id ? placeOf(order, id) : -1;
  const found = order !== null && place >= 0;
  const start = Math.max(0, place - 1);
  const nearby = useAllVirtualApiKeys({
    ...(order?.filters ?? {}),
    limit: 3,
    offset: start,
    enabled: found,
    toastOnError: false,
  });

  const fetched = nearby.data?.data;
  const total = nearby.data?.pagination.total ?? order?.total ?? 0;
  useEffect(() => {
    const latest = read();
    if (!fetched || !latest) return;
    const ids = { ...latest.ids };
    fetched.forEach((row, index) => {
      ids[start + index] = row.id;
    });
    write({ ...latest, total, ids });
  }, [fetched, start, total]);

  if (!order || !found) return null;
  const at = (index: number) => {
    const fromWindow = fetched?.[index - start]?.id;
    const known = fromWindow ?? order.ids[index];
    return known ? KEY_HREF(known) : null;
  };
  return {
    position: place + 1,
    total,
    previousHref: place > 0 ? at(place - 1) : null,
    nextHref: place + 1 < total ? at(place + 1) : null,
  };
}

function placeOf(order: ListOrder, id: string) {
  for (const [place, candidate] of Object.entries(order.ids)) {
    if (candidate === id) return Number(place);
  }
  return -1;
}

function read(): ListOrder | null {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as ListOrder) : null;
  } catch {
    return null;
  }
}

function write(order: ListOrder) {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(order));
  } catch {
    // Storage full or blocked: the stepper simply doesn't show.
  }
}
