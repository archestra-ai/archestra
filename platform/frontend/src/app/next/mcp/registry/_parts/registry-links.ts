import type { MyListRowItem } from "@/app/next/_parts/my-list-row";

/** Where the /next MCP Registry pages live. */
export const REGISTRY_HREF = "/next/mcp/registry";
const NEW_SERVER_HREF = `${REGISTRY_HREF}/new`;

/** The New page, opened at the public catalog or at the empty form. */
export function newServerHref(source: "catalog" | "custom"): string {
  return `${NEW_SERVER_HREF}?source=${source}`;
}

/** The New page, filled in from a server on the reader's computer. */
export function newDeviceServerHref(id: string): string {
  return `${NEW_SERVER_HREF}?device=${encodeURIComponent(id)}`;
}

export function serverHref(id: string): string {
  return `${REGISTRY_HREF}/${encodeURIComponent(id)}`;
}

/** A server's row, as the reader's own list knows it. */
export function registryListItem(row: {
  id: string;
  name: string;
  authorId?: string | null;
}): MyListRowItem {
  return {
    resource: "mcpRegistry",
    id: row.id,
    name: row.name,
    authorId: row.authorId,
  };
}

const OLD_REGISTRY_HREF = "/mcp/registry";

/**
 * An old registry link (`/mcp/registry/<id>?tab=logs`, `/edit`, `/new?clone=`)
 * moved onto the /next pages, which keep the same paths and params. Other
 * links pass through.
 */
export function toNextRegistryHref(href: string): string {
  return href === OLD_REGISTRY_HREF ||
    href.startsWith(`${OLD_REGISTRY_HREF}/`) ||
    href.startsWith(`${OLD_REGISTRY_HREF}?`)
    ? `/next${href}`
    : href;
}
