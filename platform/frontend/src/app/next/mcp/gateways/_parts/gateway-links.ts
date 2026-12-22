/**
 * Where the /next MCP gateway pages live, and how the old links find them.
 *
 * The old list opened create, edit and view dialogs from `?create=true`,
 * `?edit=<id>` and `?view=<id>` (plus `?openTools=true`), and its record page
 * had tabs (`?section=connect|settings|permissions`). Those links are still
 * shared and bookmarked, so the list forwards them here and the record page
 * reads the old section names as places to scroll to.
 */

export const GATEWAYS_HREF = "/next/mcp/gateways";
export const NEW_GATEWAY_HREF = `${GATEWAYS_HREF}/new`;

/** The parts of a gateway's page a link can ask for. */
export type GatewaySection = "connect" | "settings" | "permissions";

const SECTIONS: readonly GatewaySection[] = [
  "connect",
  "settings",
  "permissions",
];

export function gatewayHref(id: string, section?: GatewaySection): string {
  const base = `${GATEWAYS_HREF}/${encodeURIComponent(id)}`;
  return section ? `${base}?section=${section}` : base;
}

/** The section a `?section=` value names, or null when it names none. */
export function parseGatewaySection(
  value: string | null | undefined,
): GatewaySection | null {
  return SECTIONS.find((section) => section === value) ?? null;
}

/**
 * Where a legacy list link (`?create`, `?edit`, `?view`) now lands, with the
 * rest of its query carried along. Null when the link asks for none of them.
 */
export function resolveLegacyGatewayRedirect(
  searchParams: URLSearchParams,
): string | null {
  const carried = new URLSearchParams(searchParams.toString());
  for (const consumed of ["create", "edit", "view", "openTools"]) {
    carried.delete(consumed);
  }
  if (searchParams.get("create") === "true") {
    return withQuery(NEW_GATEWAY_HREF, carried);
  }
  const editId = searchParams.get("edit");
  if (editId) {
    const query = new URLSearchParams(carried);
    query.set("section", "settings");
    if (searchParams.get("openTools") === "true")
      query.set("openTools", "true");
    return withQuery(gatewayHref(editId), query);
  }
  const viewId = searchParams.get("view");
  if (viewId) return withQuery(gatewayHref(viewId), carried);
  return null;
}

/**
 * `/next/mcp/gateways/[id]/edit`: the gateway's own page, which is also where
 * it is edited. An old `?step=` asked for the settings, so it becomes
 * `?section=settings`; everything else (`openTools`) travels along.
 */
export function gatewayEditRedirectHref(
  id: string,
  searchParams: URLSearchParams,
): string {
  const query = new URLSearchParams(searchParams.toString());
  const step = query.get("step");
  query.delete("step");
  if (step && !query.has("section")) query.set("section", "settings");
  return withQuery(gatewayHref(id), query);
}

function withQuery(href: string, query: URLSearchParams): string {
  const rest = query.toString();
  if (!rest) return href;
  return `${href}${href.includes("?") ? "&" : "?"}${rest}`;
}
