"use client";

import {
  DEFAULT_RESOURCE_ACCESS_RELATIONS,
  type MyListFilter,
  type MyListResource,
  RESOURCE_ACCESS_RELATIONS,
  type ResourceAccessRelation,
} from "@archestra/shared";
import { useEffect } from "react";
import { SidebarAreaMemory } from "@/app/_parts/sidebar-areas";
import {
  type FilterCategory,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
import { RESOURCE_ACCESS_FILTER_PARAMS } from "@/components/resource-access-filter";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useNewToMe } from "@/lib/my-list.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";

/**
 * What a list page shows. My assets has the reader's own list (what they
 * made, added or are required to have) and, on request, what is suggested to
 * them. A registry, inside All settings, has everything they can read.
 */
export type MyListView = Exclude<MyListFilter, "reachable"> | "all";

type ListKind = "agents" | "skills" | "mcp";

export const LIST_PAGES: Record<
  ListKind,
  {
    mine: { title: string; href: string };
    all: { title: string; href: string };
    resources: readonly MyListResource[];
  }
> = {
  agents: {
    mine: { title: "Agents", href: "/next/agents" },
    all: { title: "All agents", href: "/next/registries/agents" },
    resources: ["agent", "externalAgent"],
  },
  skills: {
    mine: { title: "Skills", href: "/next/skills" },
    all: { title: "All skills", href: "/next/registries/skills" },
    resources: ["skill"],
  },
  mcp: {
    mine: { title: "MCPs", href: "/next/mcp/registry" },
    all: { title: "All MCP servers", href: "/next/registries/mcp" },
    resources: ["mcpRegistry"],
  },
};

/**
 * One list page serves both places, and its address says which. A link that
 * asks My assets for what only the registry has (an access filter, deleted
 * ones) goes on to the registry.
 */
export function useMyList(
  kind: ListKind,
  options: {
    /** URL params only the registry answers to. */
    registryParams?: string[];
    /** The URL asks for the registry in a way no param's name can tell. */
    needsRegistry?: boolean;
  } = {},
) {
  const { mine, all, resources } = LIST_PAGES[kind];
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const onRegistry = pathname === all.href;
  const newCount = useNewToMe(resources, { enabled: !onRegistry });
  const registryParams = [
    ...RESOURCE_ACCESS_FILTER_PARAMS,
    ...(options.registryParams ?? []),
  ];
  const redirectTo =
    !onRegistry &&
    (options.needsRegistry ||
      registryParams.some((param) => searchParams.has(param)))
      ? `${all.href}?${searchParams.toString()}`
      : null;
  useEffect(() => {
    if (redirectTo) router.replace(redirectTo);
  }, [redirectTo, router]);

  const view: MyListView = onRegistry
    ? "all"
    : // Suggested MCP servers are among the available ones instead.
      kind !== "mcp" && searchParams.get(MY_LIST_PARAM) === "new"
      ? "new"
      : "mine";
  const showMine = () => router.replace(mine.href);
  return {
    view,
    onRegistry,
    /** Leaving for the registry: there is nothing to show here. */
    redirecting: redirectTo !== null,
    title: onRegistry ? all.title : mine.title,
    registry: all,
    /** The `list` to ask the API for. */
    list: view === "all" ? undefined : view,
    newCount,
    newHref: `${mine.href}?${MY_LIST_PARAM}=new`,
    showMine,
    /** A chip that says only new ones show, and takes the reader back. */
    category: {
      id: "my-list",
      label: "My list",
      summary: "New",
      active: true,
      visible: view === "new",
      onClear: showMine,
      panel: (
        <FilterSingleChoice
          options={[
            { value: "mine", label: "In my list" },
            { value: "new", label: "New" },
          ]}
          value="new"
          onChange={(value) => {
            if (value === "mine") showMine();
          }}
        />
      ),
    } satisfies FilterCategory,
  };
}

/**
 * What a list shows until the access filter is set. A registry has everything
 * from the start, so someone who reads every object also sees the ones nobody
 * shared with them.
 */
export function useDefaultAccess(kind: ListKind): ResourceAccessRelation[] {
  const { all, resources } = LIST_PAGES[kind];
  const onRegistry = usePathname() === all.href;
  const [resource] = resources;
  const { data: readsAll } = useHasPermissions(
    resource === "externalAgent"
      ? { agent: ["read"] }
      : { [resource]: ["read"] },
    "*",
  );
  return onRegistry && readsAll
    ? RESOURCE_ACCESS_RELATIONS
    : DEFAULT_RESOURCE_ACCESS_RELATIONS;
}

/** A record page's way back: to the registry when it was opened from there. */
export function listBackLink(kind: ListKind): { label: string; href: string } {
  const { mine, all } = LIST_PAGES[kind];
  const page = openedFromRegistry() ? all : mine;
  return { label: page.title, href: page.href };
}

// === Internal helpers

const MY_LIST_PARAM = "list";

function openedFromRegistry(): boolean {
  try {
    return (
      new SidebarAreaMemory(window.sessionStorage).lastArea() === "settings"
    );
  } catch {
    return false;
  }
}
