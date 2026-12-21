import { useId, useRef } from "react";

/**
 * Stable React keys for a list of plain values (prompts, links, pages) that
 * has no ids of its own: one per row, kept while rows are typed into, so an
 * input never loses focus. Remove a row's key with `keys.splice(index, 1)`
 * in the same change that removes the row.
 */
export function useRowKeys(count: number) {
  const instance = useId();
  const next = useRef(0);
  const keys = useRef<string[]>([]);
  while (keys.current.length < count)
    keys.current.push(`${instance}-${++next.current}`);
  keys.current.length = count;
  return keys.current;
}
