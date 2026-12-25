import {
  createMcpOAuthFetch,
  McpOAuthOutboundError,
} from "@/services/mcp-oauth-fetch";
import { ApiError } from "@/types";

export type ResourceMetadataDiscoveryOptions = {
  fetchFn?: typeof fetch;
  resourceMetadataUrl?: string;
};

/** Metadata that does not describe the resource or server it was read for. */
export class OAuthMetadataValidationError extends ApiError {
  constructor(message: string) {
    super(502, message);
  }
}

/**
 * Discover OAuth resource metadata (for MCP servers)
 * Sends MCP-Protocol-Version header for MCP-aware servers
 */
export async function discoverOAuthResourceMetadata(
  serverUrl: string,
  overrides?: ResourceMetadataDiscoveryOptions,
) {
  // MCP SDK uses "path-aware discovery": /.well-known/{type}{pathname}{search}
  // For https://huggingface.co/mcp -> https://huggingface.co/.well-known/oauth-protected-resource/mcp
  // Like the SDK, fall back to the root well-known document for servers that
  // publish their metadata only at /.well-known/oauth-protected-resource.
  const url = new URL(serverUrl);
  const pathname = url.pathname.endsWith("/")
    ? url.pathname.slice(0, -1)
    : url.pathname;
  const rootWellKnownUrl = `${url.origin}/.well-known/oauth-protected-resource`;
  const pathWellKnownUrl = `${rootWellKnownUrl}${pathname}`;
  const wellKnownUrls = overrides?.resourceMetadataUrl
    ? [overrides.resourceMetadataUrl]
    : [
        ...new Set([
          // RFC 9728 section 3.1 keeps the query of the resource identifier.
          `${pathWellKnownUrl}${url.search}`,
          pathWellKnownUrl,
          rootWellKnownUrl,
        ]),
      ];
  // Servers commonly name themselves without the query or trailing slash of the
  // configured URL. Origin and path must still be the configured ones.
  const serverResources = [
    serverUrl,
    ...[url.pathname, pathname].flatMap((path) => [
      `${url.origin}${path}${url.search}`,
      `${url.origin}${path}`,
    ]),
  ];

  let lastError: unknown;
  let originResourceError: OAuthMetadataValidationError | undefined;
  for (const wellKnownUrl of wellKnownUrls) {
    try {
      const response = await (overrides?.fetchFn ?? createMcpOAuthFetch())(
        wellKnownUrl,
        {
          headers: {
            "MCP-Protocol-Version": "2025-06-18",
            Accept: "application/json",
          },
        },
      );

      if (!response.ok) {
        throw new Error(
          `Failed to fetch resource metadata: ${response.status}`,
        );
      }

      const metadata = await response.json();
      // The root fallback describes the origin, while a path-aware document
      // describes the resource used to construct it. An explicit metadata URL
      // still describes the configured MCP endpoint.
      const expectedResources =
        !overrides?.resourceMetadataUrl &&
        wellKnownUrl === rootWellKnownUrl &&
        pathname !== ""
          ? [url.origin]
          : serverResources;
      if (!expectedResources.includes(metadata?.resource)) {
        const error = new OAuthMetadataValidationError(
          `Protected resource metadata resource does not match the requested resource (expected: ${metadataDiagnosticUrl(expectedResources[0])}; received: ${metadataDiagnosticUrl(metadata?.resource)})`,
        );
        if (
          !overrides?.resourceMetadataUrl &&
          wellKnownUrl !== rootWellKnownUrl &&
          metadata?.resource === url.origin
        ) {
          // Some servers serve origin metadata at every well-known path.
          // Discard this document and independently validate the root document;
          // none of its scopes or authorization servers are trusted here.
          originResourceError = error;
          continue;
        }
        throw error;
      }
      return metadata;
    } catch (error) {
      if (
        error instanceof McpOAuthOutboundError ||
        error instanceof OAuthMetadataValidationError
      )
        throw error;
      lastError = error;
    }
  }

  // A failed root lookup must not turn an identity failure into a transport
  // failure that callers can bypass with legacy discovery or endpoint overrides.
  if (originResourceError) throw originResourceError;

  throw new Error(
    `Resource metadata discovery failed: ${lastError instanceof Error ? lastError.message : "Unknown error"}`,
  );
}

/**
 * Preserve identifier spelling (validation is exact), but never display credentials,
 * query parameters, fragments, or arbitrary content from malformed metadata.
 */
export function metadataDiagnosticUrl(value: unknown): string {
  if (typeof value !== "string" || !value) return "missing";
  if (!URL.canParse(value) || !/^https?:\/\//i.test(value))
    return "invalid URL";
  const parsed = new URL(value);
  const display =
    parsed.username || parsed.password
      ? `${parsed.protocol}//${parsed.host}${parsed.pathname}`
      : value.split(/[?#]/)[0];
  return JSON.stringify(display).slice(1, -1).slice(0, 512);
}
