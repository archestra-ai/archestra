export const OAUTH_CLIENTS_HREF = "/next/settings/oauth-clients";

/** An OAuth client's page, on one of its tabs. */
export function oauthClientHref(id: string, tab?: "federated-credentials") {
  return `${OAUTH_CLIENTS_HREF}/${encodeURIComponent(id)}${tab ? `?tab=${tab}` : ""}`;
}
