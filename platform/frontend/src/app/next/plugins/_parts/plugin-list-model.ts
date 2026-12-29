import { pluginRepository } from "@/app/plugins/_parts/plugin-source-icon";
import { RESOURCE_ACCESS_FILTER_PARAMS } from "@/components/resource-access-filter";
import type { PluginListItem } from "@/lib/plugins/plugin.query";

/**
 * The plugins list's own logic, apart from its look: which plugins a search
 * and the filters keep, in which order, and the words the list uses for a
 * plugin's platforms. The API returns every plugin the reader can see in one
 * read, so search, the client, platform, source and repository filters and
 * the sort all run here.
 */

export type PluginListFilters = {
  /** Lower-cased search term; empty for none. */
  search: string;
  /** A client type, or "all". */
  client: string;
  /** "posix", "windows" or "all". */
  platform: string;
  /** "github", "manual" or "all". */
  source: string;
  /** A repository as `pluginRepository` names it; empty for any. */
  sourceRepo: string;
};

type FilterablePlugin = Pick<
  PluginListItem,
  | "displayName"
  | "description"
  | "pluginSlug"
  | "sourceRepo"
  | "sourceMarketplaceRepo"
  | "sourceProvider"
  | "sourceOrigin"
  | "clientType"
  | "supportedPlatforms"
  | "sourceKind"
>;

/** The plugins the search and filters keep, sorted by name. */
export function filterPlugins<T extends FilterablePlugin>({
  plugins,
  filters,
  descending,
}: {
  plugins: readonly T[];
  filters: PluginListFilters;
  descending: boolean;
}): T[] {
  const { search, client, platform, source, sourceRepo } = filters;
  return plugins
    .filter((plugin) => {
      if (
        search &&
        !`${plugin.displayName} ${plugin.description} ${plugin.pluginSlug} ${plugin.sourceRepo ?? ""} ${plugin.sourceMarketplaceRepo ?? ""}`
          .toLowerCase()
          .includes(search)
      ) {
        return false;
      }
      if (client !== "all" && plugin.clientType !== client) return false;
      if (
        platform !== "all" &&
        !plugin.supportedPlatforms.includes(platform as "posix" | "windows")
      ) {
        return false;
      }
      if (source === "github" && plugin.sourceKind !== "github") return false;
      if (source === "manual" && plugin.sourceKind !== "manual") return false;
      if (sourceRepo && pluginRepository(plugin) !== sourceRepo) return false;
      return true;
    })
    .sort(
      (left, right) =>
        left.displayName.localeCompare(right.displayName) *
        (descending ? -1 : 1),
    );
}

/**
 * The repositories the Repository filter offers, sorted: every imported
 * plugin's, plus one named in the URL even when no plugin comes from it, so
 * the filter that narrows the list can still show what it is set to.
 */
export function pluginRepositories(
  plugins: readonly FilterablePlugin[],
  sourceRepo: string,
): string[] {
  return Array.from(
    new Set(
      [...plugins.map(pluginRepository), sourceRepo].filter(
        (repo): repo is string => !!repo,
      ),
    ),
  ).sort((left, right) => left.localeCompare(right));
}

/**
 * Every URL parameter Clear filters removes, set to null for
 * `updateQueryParams`: the search, each filter, the deleted view, the page,
 * the access filters and the labels, as the old list cleared them.
 */
export function clearedFilterParams(): Record<string, null> {
  return Object.fromEntries(
    [
      "search",
      "client",
      "platform",
      "source",
      "state",
      "status",
      "sourceRepo",
      "page",
      "scope",
      "teamIds",
      "authorIds",
      "excludeAuthorIds",
      ...RESOURCE_ACCESS_FILTER_PARAMS,
      "labels",
    ].map((param) => [param, null]),
  );
}

/** "macOS and Linux, Windows": the platforms in words, for a label. */
export function platformsLabel(
  platforms: readonly ("posix" | "windows")[],
): string {
  return [
    platforms.includes("posix") ? "macOS and Linux" : null,
    platforms.includes("windows") ? "Windows" : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** "Runs on macOS and Linux": the platforms as a chip under the title. */
export function platformsPhrase(
  platforms: readonly ("posix" | "windows")[],
): string {
  const posix = platforms.includes("posix");
  const windows = platforms.includes("windows");
  if (posix && windows) return "Runs on macOS, Linux and Windows";
  if (posix) return "Runs on macOS and Linux";
  if (windows) return "Runs on Windows";
  return "No platform chosen";
}

/** The rows of one page of a list held in memory, with the page clamped. */
export function pageOf<T>({
  rows,
  pageIndex,
  pageSize,
}: {
  rows: readonly T[];
  pageIndex: number;
  pageSize: number;
}): { rows: T[]; pageIndex: number } {
  const lastPage = Math.max(0, Math.ceil(rows.length / pageSize) - 1);
  // A page past the end (rows deleted, a filter narrowed) shows the last one.
  const page = Math.min(pageIndex, lastPage);
  return {
    rows: rows.slice(page * pageSize, (page + 1) * pageSize),
    pageIndex: page,
  };
}

/**
 * The selection after one row's box is clicked. With Shift held, every row
 * between the last one clicked and this one takes this row's new state.
 */
export function selectRows({
  ids,
  selected,
  id,
  on,
  anchor,
  shift,
}: {
  /** The rows in the order the list shows them. */
  ids: readonly string[];
  selected: Readonly<Record<string, boolean>>;
  id: string;
  on: boolean;
  anchor: string | null;
  shift: boolean;
}): Record<string, boolean> {
  const from = anchor === null ? -1 : ids.indexOf(anchor);
  const to = ids.indexOf(id);
  if (!shift || from === -1 || to === -1) return { ...selected, [id]: on };
  const [start, end] = from < to ? [from, to] : [to, from];
  const next = { ...selected };
  for (const each of ids.slice(start, end + 1)) next[each] = on;
  return next;
}
