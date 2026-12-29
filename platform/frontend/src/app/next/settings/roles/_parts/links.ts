export const ROLES_HREF = "/next/settings/roles";

export function roleHref(id: string) {
  return `${ROLES_HREF}/${encodeURIComponent(id)}`;
}
