export const SERVICE_ACCOUNTS_HREF = "/next/settings/service-accounts";

/** A service account's page, on one of its tabs. */
export function serviceAccountHref(
  id: string,
  tab?: "api-keys" | "federated-credentials",
) {
  return `${SERVICE_ACCOUNTS_HREF}/${encodeURIComponent(id)}${tab ? `?tab=${tab}` : ""}`;
}
