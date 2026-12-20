/** Where the /next MCP Registry pages live. */
export const REGISTRY_HREF = "/next/mcp/registry";
export const NEW_SERVER_HREF = `${REGISTRY_HREF}/new`;

export function serverHref(id: string): string {
  return `${REGISTRY_HREF}/${encodeURIComponent(id)}`;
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
