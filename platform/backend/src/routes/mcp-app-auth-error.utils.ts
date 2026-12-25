import { extractMcpToolError, type McpToolError } from "@archestra/shared";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/**
 * Gives a failed MCP App tool call error text written for a person.
 *
 * The gateway words a credential failure for a model: it tells the model to
 * show a link, and it names the internal user id. An app shows that text to
 * the person using it, and the host shows its Re-authenticate notice above the
 * app. So an app gets the line the chat's tool card shows for the same error
 * (`resolveToolAuthPrompt` in the frontend) instead. The structured error
 * keeps its fields, so the host still finds it; only its message changes.
 */
export function withAppFacingAuthErrorText(
  result: CallToolResult,
): CallToolResult {
  if (!result.isError) {
    return result;
  }
  const error = extractMcpToolError(result);
  const message = error ? appFacingMessage(error) : null;
  if (!error || !message) {
    return result;
  }

  const archestraError = { ...error, message };
  return {
    ...result,
    content: [{ type: "text", text: message }],
    ...(result._meta && { _meta: { ...result._meta, archestraError } }),
    ...(result.structuredContent && {
      structuredContent: { ...result.structuredContent, archestraError },
    }),
  };
}

function appFacingMessage(error: McpToolError): string | null {
  switch (error.type) {
    case "auth_expired":
      return `${CARD_TITLE}: ${credentialSubject(error)} for "${error.catalogName}" have expired or are invalid. Re-authenticate to continue using this tool.`;
    case "assigned_credential_unavailable":
      // The card asks for the agent owner; an app has no agent, so it names
      // the owner of the connection instead.
      return `${CARD_TITLE}: Credentials for "${error.catalogName}" have expired or are invalid. Ask the owner of this connection or an admin to re-authenticate.`;
    default:
      return null;
  }
}

/** The chat card's subject for whose credentials failed. */
function credentialSubject(
  error: Extract<McpToolError, { type: "auth_expired" }>,
): string {
  switch (error.credentialScope) {
    case "personal":
      return "Your personal credentials";
    case "team":
      return error.credentialTeamName
        ? `The ${error.credentialTeamName} team's credentials`
        : "Your team's credentials";
    case "org":
      return "The organization's credentials";
    default:
      return "Your credentials";
  }
}

const CARD_TITLE = "Expired / Invalid Authentication";
