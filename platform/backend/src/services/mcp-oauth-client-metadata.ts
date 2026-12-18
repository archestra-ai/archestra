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
  client_uri: z.string().url(),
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
 * The URL this instance's document is served at, which is also the
 * `client_id` it presents to authorization servers.
 */
export function getMcpOAuthClientMetadataUrl(): string {
  return `${config.frontendBaseUrl}${MCP_OAUTH_CLIENT_METADATA_PATH}`;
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
    client_name: await resolveInstanceBrandName(),
    client_uri: config.frontendBaseUrl,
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
    return `its URL ${documentUrl.href} is not HTTPS. Set ARCHESTRA_FRONTEND_URL to this instance's public HTTPS URL`;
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
