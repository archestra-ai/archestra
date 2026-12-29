export const ENVIRONMENTS_HREF = "/next/settings/environments";

/**
 * An environment's page; `"default"` is the organization's Default
 * environment. `section` scrolls to one of its sections.
 */
export function environmentHref(id: string, section?: "egress") {
  return `${ENVIRONMENTS_HREF}/${encodeURIComponent(id)}${section ? `?section=${section}` : ""}`;
}
