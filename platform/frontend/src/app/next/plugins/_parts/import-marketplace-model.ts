import { PLUGIN_MARKETPLACE_IMPORT_LIMIT } from "@archestra/shared";
import { CONNECT_CLIENTS, type ConnectClient } from "@/app/connection/clients";
import type { GithubPluginMarketplace } from "@/lib/plugins/plugin.query";

/**
 * The marketplace import's logic, apart from its look: which rows a scanned
 * repository offers, which of them are already imported, and how a click
 * (or a shift-click) changes the selection within the import limit.
 */

export type MarketplaceEntry = GithubPluginMarketplace["entries"][number];
/** One importable row: a marketplace entry for one client. */
export type ImportRow = MarketplaceEntry & { key: string };

/**
 * Every importable row. Claude Desktop installs Claude Code's plugin format,
 * so each Claude Code entry also gets a Claude Desktop row, unless the
 * marketplace lists its own Desktop entry of that name.
 */
export function importRows(entries: readonly MarketplaceEntry[]): ImportRow[] {
  const desktopNames = new Set(
    entries
      .filter((entry) => entry.clientType === "claude-desktop")
      .map((entry) => entry.name),
  );
  return entries.flatMap((entry) => {
    const row = { ...entry, key: `${entry.clientType}:${entry.name}` };
    return entry.clientType === "claude-code" && !desktopNames.has(entry.name)
      ? [
          row,
          {
            ...entry,
            clientType: "claude-desktop" as const,
            key: `claude-desktop:${entry.name}`,
          },
        ]
      : [row];
  });
}

/** The key an imported plugin and a marketplace row share. */
export function marketplaceEntryKey(params: {
  repo: string;
  pluginName: string;
  clientType: string | null;
}): string {
  return `${normalizeRepository(params.repo)}::${params.pluginName.toLowerCase()}::${params.clientType}`;
}

/** The clients the marketplace's entries are for, in the app's order. */
export function marketplaceClientOptions(
  entries: readonly { clientType: string | null }[],
): ConnectClient[] {
  return CONNECT_CLIENTS.filter((client) =>
    entries.some((entry) => entry.clientType === client.id),
  );
}

/**
 * The rows that start selected after a scan: supported, for a client the
 * marketplace targets, not imported yet, up to the import limit.
 */
export function initialSelection(params: {
  rows: readonly ImportRow[];
  clients: readonly ConnectClient[];
  isImported: (row: ImportRow) => boolean;
}): Set<string> {
  return new Set(
    params.rows
      .filter(
        (row) =>
          row.supported &&
          params.clients.some((client) => client.id === row.clientType) &&
          !params.isImported(row),
      )
      .slice(0, PLUGIN_MARKETPLACE_IMPORT_LIMIT)
      .map((row) => row.key),
  );
}

/**
 * The selection after a click on one row. A shift-click selects (or
 * clears) every row between the last one clicked and this one. Additions
 * stop at the import limit.
 */
export function toggleSelection(params: {
  selected: ReadonlySet<string>;
  /** The selectable rows in view, in their order. */
  orderedKeys: readonly string[];
  key: string;
  /** The row clicked before this one, for a shift-click. */
  anchor: string | null;
  range: boolean;
  limit?: number;
}): Set<string> {
  const limit = params.limit ?? PLUGIN_MARKETPLACE_IMPORT_LIMIT;
  const next = new Set(params.selected);
  const turnOn = !params.selected.has(params.key);
  let keys: readonly string[] = [params.key];
  if (params.range && params.anchor) {
    const from = params.orderedKeys.indexOf(params.anchor);
    const to = params.orderedKeys.indexOf(params.key);
    if (from !== -1 && to !== -1) {
      keys = params.orderedKeys.slice(
        Math.min(from, to),
        Math.max(from, to) + 1,
      );
    }
  }
  for (const key of keys) {
    if (!turnOn) next.delete(key);
    else if (next.size < limit || next.has(key)) next.add(key);
  }
  return next;
}

/**
 * The selection after the "select all" box: with every visible row selected,
 * or the limit reached with some of them selected, it clears the visible
 * rows; otherwise it adds visible rows until the limit.
 */
export function toggleAllVisible(params: {
  selected: ReadonlySet<string>;
  visibleKeys: readonly string[];
  limit?: number;
}): Set<string> {
  const limit = params.limit ?? PLUGIN_MARKETPLACE_IMPORT_LIMIT;
  const next = new Set(params.selected);
  const all =
    params.visibleKeys.length > 0 &&
    params.visibleKeys.every((key) => next.has(key));
  const some = params.visibleKeys.some((key) => next.has(key));
  if (all || (next.size >= limit && some)) {
    for (const key of params.visibleKeys) next.delete(key);
    return next;
  }
  for (const key of params.visibleKeys) {
    if (next.size >= limit) break;
    next.add(key);
  }
  return next;
}

/**
 * The counts line over the list: "3 of 40 selected, 25 max per import,
 * 2 imported, 1 unsupported". Only the parts that apply.
 */
export function importCountsLine(params: {
  selected: number;
  importable: number;
  imported: number;
  unsupported: number;
  limit?: number;
}): string {
  const limit = params.limit ?? PLUGIN_MARKETPLACE_IMPORT_LIMIT;
  return [
    `${params.selected} of ${params.importable} selected`,
    params.importable > limit && `${limit} max per import`,
    params.imported > 0 && `${params.imported} imported`,
    params.unsupported > 0 && `${params.unsupported} unsupported`,
  ]
    .filter(Boolean)
    .join(", ");
}

/** The API's reason with a full stop, as the dialog's other notices end. */
export function asSentence(reason: string): string {
  const trimmed = reason.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** `owner/repo` or `group/sub/project`, whatever host or form it came in. */
function normalizeRepository(value: string): string {
  const path = value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  const [first, ...rest] = path.split("/");
  return first.includes(".") || first.includes(":") ? rest.join("/") : path;
}
