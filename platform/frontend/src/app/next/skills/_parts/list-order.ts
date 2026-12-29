"use client";

import {
  useListNeighbours as useNeighbours,
  useRememberListOrder as useRemember,
} from "@/lib/hooks/use-list-order";
import { skillPageHref } from "./skill-list-model";

const LIST = "skills";

/**
 * The Skills list remembers the standalone skills it shows, in order, so a
 * skill opened from it can step to its neighbours. The list merges three
 * sources and pages them itself, so it remembers every id it holds from
 * offset 0 and needs no window to fetch more.
 */
export function useRememberSkillOrder(args: {
  filters: unknown;
  offset: number;
  ids: string[];
  total: number;
  ready: boolean;
}) {
  useRemember({ list: LIST, ...args });
}

/** Where this skill sits in the list it was opened from. */
export function useSkillNeighbours(id: string | undefined) {
  return useNeighbours({ list: LIST, id, href: (each) => skillPageHref(each) });
}
