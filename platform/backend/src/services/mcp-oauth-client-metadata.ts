import { DEFAULT_APP_NAME } from "@archestra/shared";
import { z } from "zod";
import config from "@/config";
import { OrganizationModel } from "@/models";
import {
  MCP_OAUTH_CLIENT_METADATA_PATH,
  MCP_OAUTH_REDIRECT_PAGE_PATH,
} from "@/routes/route-paths";

/**
 * Archestra's OAuth Client ID Metadata Document (CIMD), used when Archestra
 * signs in to a remote MCP server as an OAuth client.
 *
 * An authorization server that advertises `client_id_metadata_document_supported`
 * accepts an HTTPS URL as the `client_id` and fetches this document from it
 * instead of requiring dynamic client registration (MCP authorization spec,
 * "Client ID Metadata Documents"; draft-ietf-oauth-client-id-metadata-document).
 * The document is public by design: it carries no secret, only who the client
 * is and where it may be redirected.
 */
export const McpOAuthClientMetadataDocumentSchema = z.object({
  client_id: z.string().url(),
  client_name: z.string(),
  client_uri: z.string().url().optional(),
  redirect_uris: z.array(z.string().url()),
  grant_types: z.array(z.string()),
  response_types: z.array(z.string()),
  token_endpoint_auth_method: z.literal("none"),
  application_type: z.literal("native"),
});
export type McpOAuthClientMetadataDocument = z.infer<
  typeof McpOAuthClientMetadataDocumentSchema
>;

/**
 * The URL authorization servers fetch this instance's document from, which is
 * also the `client_id` it presents to them: the operator's public URL when
 * `ARCHESTRA_MCP_OAUTH_CLIENT_METADATA_URL` is set, for an instance in a
 * private network, otherwise the document's own URL under the frontend URL.
 */
export function getMcpOAuthClientMetadataUrl(): string {
  return (
    config.mcpOAuth.clientMetadataUrl ??
    `${config.frontendBaseUrl}${MCP_OAUTH_CLIENT_METADATA_PATH}`
  );
}

/** The only redirect URI the document lists: this instance's callback page. */
function getMcpOAuthClientMetadataRedirectUri(): string {
  return `${config.frontendBaseUrl}${MCP_OAUTH_REDIRECT_PAGE_PATH}`;
}

export async function buildMcpOAuthClientMetadataDocument(): Promise<McpOAuthClientMetadataDocument> {
  return {
    // The spec requires `client_id` to equal the URL the document was fetched
    // from, byte for byte.
    client_id: getMcpOAuthClientMetadataUrl(),
    client_name:
      config.mcpOAuth.clientName ?? (await resolveInstanceBrandName()),
    // A public URL means the frontend URL is private: authorization servers
    // would link their consent screens to an address only the network
    // reaches. `client_uri` is optional, so the document leaves it out.
    ...(!config.mcpOAuth.clientMetadataUrl && {
      client_uri: config.frontendBaseUrl,
    }),
    // Only the user's browser follows the redirect, so it stays this
    // instance's own callback page even when the frontend URL is private.
    redirect_uris: [getMcpOAuthClientMetadataRedirectUri()],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    // A public URL cannot carry a shared secret: the client is public and
    // proves possession of the authorization code with PKCE.
    token_endpoint_auth_method: "none",
    // Same as dynamic registration (SEP-837): OIDC servers default an omitted
    // application_type to "web", which rejects the http://localhost redirect
    // URIs a self-hosted deployment uses.
    application_type: "native",
  };
}

/**
 * Why this instance cannot sign in with its Client ID Metadata Document for a
 * flow that redirects to `redirectUri`, or `null` when it can.
 */
export function getMcpOAuthClientMetadataUnavailableReason(
  redirectUri: string,
): string | null {
  const documentUrl = new URL(getMcpOAuthClientMetadataUrl());
  // Authorization servers reject a non-HTTPS client_id. Loopback stays
  // allowed so a local authorization server works in development.
  if (documentUrl.protocol !== "https:" && !isLoopbackHost(documentUrl)) {
    return `its URL ${documentUrl.href} is not HTTPS. Set ARCHESTRA_FRONTEND_URL to this instance's public HTTPS URL, or ARCHESTRA_MCP_OAUTH_CLIENT_METADATA_URL to a public HTTPS URL that serves the document`;
  }
  const documentRedirectUri = getMcpOAuthClientMetadataRedirectUri();
  if (redirectUri !== documentRedirectUri) {
    return `it allows only the redirect URI ${documentRedirectUri}, and this server's redirect URI is ${redirectUri}. Set the redirect URI to ${documentRedirectUri}`;
  }
  return null;
}

function isLoopbackHost(url: URL): boolean {
  return (
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "[::1]"
  );
}

/**
 * The document belongs to the instance, not to one organization or catalog
 * item, so its name is the instance's brand: the first organization's app name
 * when full white-labeling is on, the product name otherwise.
 */
async function resolveInstanceBrandName(): Promise<string> {
  const defaultBrandName = `${DEFAULT_APP_NAME} Platform`;
  if (!config.enterpriseFeatures.fullWhiteLabeling) {
    return defaultBrandName;
  }
  const organization = await OrganizationModel.getFirst();
  return organization?.appName?.trim() || defaultBrandName;
}
