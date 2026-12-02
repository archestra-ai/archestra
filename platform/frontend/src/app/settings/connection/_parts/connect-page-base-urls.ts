import config from "@/lib/config/config";

/**
 * Whether this deployment has base URLs to choose between. A deployment
 * reachable under one URL (`NEXT_PUBLIC_ARCHESTRA_API_BASE_URL`) has nothing
 * to describe, hide or pre-select, so the Connect page settings leave the
 * block out and the page's description does not promise it.
 */
export function connectPageOffersBaseUrls(): boolean {
  return config.api.externalProxyUrls.length > 1;
}
