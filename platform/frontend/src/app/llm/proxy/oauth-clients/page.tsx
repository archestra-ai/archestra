import { ClientRedirect } from "@/components/client-redirect";

/**
 * OAuth clients used to be managed here, under the LLM Proxy's tab bar, while
 * the MCP ones were reachable only from a gateway's Connect dialog. They are
 * now one list in settings, so this route only forwards: bookmarks and deep
 * links from before the move still land on the LLM half of that list.
 */
export default function LlmProxyOauthClientsRedirect() {
  return <ClientRedirect to="/settings/oauth-clients?type=llm" />;
}
