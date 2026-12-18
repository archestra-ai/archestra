import {
  type archestraApiTypes,
  EMBEDDING_ONLY_PROVIDERS,
  type EmbeddingOnlyProvider,
  isIntegrationHidden,
  type SupportedProvider,
  SupportedProviders,
} from "@archestra/shared";
import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useMemo } from "react";
import config, { getConfiguredExternalProxyUrls } from "@/lib/config/config";
import { documentOriginQueryKey } from "@/lib/connection-approval-query-keys";

/** A provider with its own LLM proxy endpoint: chat providers plus Jev. */
export type ProxyEndpointProvider = Exclude<
  SupportedProvider,
  EmbeddingOnlyProvider
>;

export type ConnectionBaseUrl = NonNullable<
  archestraApiTypes.GetOrganizationResponses["200"]["connectionBaseUrls"]
>[number];

/**
 * Pick the env URLs end users should see on /connection. Admins can hide
 * individual env URLs via `connectionBaseUrls` metadata; we filter those out.
 * If everything is hidden (or env has none), fall back to the in-cluster
 * internal URL so the page never renders an empty selector.
 */
export function resolveCandidateBaseUrls(params: {
  externalProxyUrls: readonly string[];
  internalProxyUrl: string;
  metadata: readonly ConnectionBaseUrl[] | null | undefined;
}): string[] {
  const { externalProxyUrls, internalProxyUrl, metadata } = params;
  const hidden = new Set(
    (metadata ?? []).filter((m) => m.visible === false).map((m) => m.url),
  );
  const visibleExternal = externalProxyUrls.filter((url) => !hidden.has(url));
  return visibleExternal.length > 0 ? visibleExternal : [internalProxyUrl];
}

export function resolveAdminDefaultBaseUrl(
  metadata: readonly ConnectionBaseUrl[] | null | undefined,
): string | null {
  return metadata?.find((m) => m.isDefault)?.url ?? null;
}

/**
 * The providers the LLM Proxy page lists endpoints for: every one this
 * deployment has not switched off, under Available model providers in LLM
 * settings. That is the chat providers plus decisions-only ones like Jev,
 * which serve a proxy endpoint but no chat. Embeddings-only providers have
 * no proxy endpoint at all.
 */
export function getProxyEndpointProviders(
  organization:
    | {
        modelProviderOverrides?: Record<string, { hidden?: boolean }> | null;
      }
    | null
    | undefined,
): ProxyEndpointProvider[] {
  const overrides = organization?.modelProviderOverrides ?? null;
  return SupportedProviders.filter(
    (provider): provider is ProxyEndpointProvider =>
      !EMBEDDING_ONLY_PROVIDERS.has(provider) &&
      !isIntegrationHidden(overrides, provider),
  );
}

/**
 * The connection base URL for the whole page: the admin default, then the
 * first URL the deployment offers. Users don't pick one; admins can hide env
 * URLs, and those never show up here.
 */
export function useConnectionBaseUrl(
  metadata: readonly ConnectionBaseUrl[] | null | undefined,
): string {
  // On the server there is no window: a seeded document carries its origin,
  // so the server render picks the URL the browser picks.
  const seededOrigin = useContext(QueryClientContext)?.getQueryData<string>(
    documentOriginQueryKey,
  );
  return useMemo(() => {
    const configured = getConfiguredExternalProxyUrls();
    const origin =
      typeof window !== "undefined" ? window.location.origin : seededOrigin;
    return resolveConnectionBaseUrl({
      externalProxyUrls:
        configured.length > 0 ? configured : origin ? [`${origin}/v1`] : [],
      internalProxyUrl: config.api.internalProxyUrl,
      metadata,
    });
  }, [metadata, seededOrigin]);
}

/**
 * {@link useConnectionBaseUrl} for given URLs: the server seed passes the
 * document's own origin where the browser passes `window.location.origin`.
 */
function resolveConnectionBaseUrl(params: {
  externalProxyUrls: readonly string[];
  internalProxyUrl: string;
  metadata: readonly ConnectionBaseUrl[] | null | undefined;
}): string {
  const baseUrls = resolveCandidateBaseUrls({
    ...params,
    metadata: params.metadata ?? null,
  });
  const adminDefault = resolveAdminDefaultBaseUrl(params.metadata ?? null);
  return adminDefault && baseUrls.includes(adminDefault)
    ? adminDefault
    : baseUrls[0];
}
