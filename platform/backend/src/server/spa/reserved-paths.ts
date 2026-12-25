import { BACKEND_PATH_PREFIXES } from "@archestra/shared/route-table";

/** Whether `pathname` is one of the backend's namespaces or below one. */
export function isBackendPath(pathname: string): boolean {
  return BACKEND_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}
