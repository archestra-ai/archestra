import type { ResourceVisibilityScope } from "@archestra/shared";
import {
  desktopAddPromptCopy,
  isInstallAuthAction,
  isInstallAuthResolved,
  type ToolAuthState,
} from "@/lib/chat/mcp-error-ui";
import type { AuthErrorToolProps } from "./auth-error-tool";

/**
 * What to show for a tool call that failed for lack of a usable credential:
 * the title, the explanation, and the action that fixes it. The one source of
 * this copy, so the chat's tool card and the notice above an MCP App say the
 * same thing and open the same dialog for the same error.
 *
 * `onInstallMcp` and `onReauthMcp` open the registry dialogs in place; without
 * them the action falls back to the error's registry link.
 */
export function resolveToolAuthPrompt(params: {
  toolName: string;
  authState: ToolAuthState | null;
  connectedCatalogIds: ReadonlySet<string>;
  onInstallMcp?: (catalogId: string) => void;
  onReauthMcp?: (catalogId: string, serverId: string) => void;
  /**
   * Where the prompt shows. An MCP App has no agent, so when the user cannot
   * fix the credential themselves, its prompt names the connection's owner
   * instead of the agent's.
   */
  surface?: "chat" | "mcp-app";
}): AuthErrorToolProps | null {
  const { authState, onInstallMcp, onReauthMcp } = params;
  return authCardProps({
    toolName: params.toolName,
    authState,
    connectedCatalogIds: params.connectedCatalogIds,
    surface: params.surface ?? "chat",
    ...resolveAuthActions({ authState, onInstallMcp, onReauthMcp }),
  });
}

// Names which credential expired on the re-authentication card. The returned
// subject is grammatically the plural "credentials" so it reads naturally with
// the "… have expired or are invalid" copy that follows. Falls back to the
// scope-less "Your credentials" when the resolved scope is unknown (text-parsed
// errors, or chat history predating the structured field).
function expiredCredentialSubject(params: {
  scope?: ResourceVisibilityScope;
  teamName?: string | null;
}): React.ReactNode {
  const { scope, teamName } = params;

  if (scope === "personal") {
    return (
      <>
        Your <span className="font-medium">personal</span> credentials
      </>
    );
  }

  if (scope === "team") {
    return teamName ? (
      <>
        The <span className="font-medium">{teamName}</span> team&rsquo;s
        credentials
      </>
    ) : (
      <>
        Your <span className="font-medium">team&rsquo;s</span> credentials
      </>
    );
  }

  if (scope === "org") {
    return (
      <>
        The <span className="font-medium">organization&rsquo;s</span>{" "}
        credentials
      </>
    );
  }

  return <>Your credentials</>;
}

function authCardProps(params: {
  toolName: string;
  authState: ToolAuthState | null;
  connectedCatalogIds: ReadonlySet<string>;
  surface: "chat" | "mcp-app";
  onInstall?: () => void;
  onReauth?: () => void;
}): AuthErrorToolProps | null {
  const { authState, toolName, connectedCatalogIds, onInstall, onReauth } =
    params;

  // Once the user connects a server for this catalog, the install prompt is
  // resolved — flip it to a connected state instead of an outstanding error.
  if (
    authState?.kind === "auth-required" &&
    isInstallAuthResolved({ authState, connectedCatalogIds })
  ) {
    if (authState.action === "add_desktop_mcp_server") {
      return {
        ...desktopAddPromptCopy({
          catalogName: authState.catalogName,
          resolved: true,
        }),
        variant: "success",
      };
    }
    return {
      title: "Authentication successful",
      description: <>Connected to &ldquo;{authState.catalogName}&rdquo;.</>,
      variant: "success",
    };
  }

  switch (authState?.kind) {
    case "auth-expired": {
      const displayName = authState.catalogName || toolName || "this tool";
      return {
        title: "Expired / Invalid Authentication",
        description: (
          <>
            {expiredCredentialSubject({
              scope: authState.credentialScope,
              teamName: authState.credentialTeamName,
            })}{" "}
            for &ldquo;{displayName}&rdquo; have expired or are invalid.
            Re-authenticate to continue using this tool.
          </>
        ),
        buttonText: onReauth ? "Re-authenticate" : "Manage credentials",
        buttonUrl: authState.reauthUrl,
        onAction: onReauth,
        actionTooltipText: onReauth
          ? `This will redirect you to ${displayName} to authorize access, then return you to this chat.`
          : undefined,
      };
    }
    case "assigned-credential-unavailable":
      // No action: only the connection's owner or an admin can fix it. The
      // app's wording is the line the gateway gives the app itself
      // (`withAppFacingAuthErrorText` in the backend).
      if (params.surface === "mcp-app") {
        return {
          title: "Expired / Invalid Authentication",
          description: (
            <>
              Credentials for &ldquo;{authState.catalogName}&rdquo; have expired
              or are invalid. Ask the owner of this connection or an admin to
              re-authenticate.
            </>
          ),
        };
      }
      return {
        title: "Expired / Invalid Authentication",
        description: (
          <>
            credentials for &ldquo;{authState.catalogName}&rdquo; have expired
            or are invalid. Re-authenticate to continue using this tool. Ask the
            agent owner or an admin to re-authenticate.
          </>
        ),
      };
    case "auth-required": {
      // A desktop MCP server has no credentials: the user adds it to their
      // computer, in the registry's dialog for that.
      if (authState.action === "add_desktop_mcp_server") {
        return {
          ...desktopAddPromptCopy({
            catalogName: authState.catalogName,
            resolved: false,
          }),
          buttonUrl: authState.actionUrl,
          onAction: onInstall,
          openInNewTab: true,
        };
      }
      const isIdentityProviderConnect =
        authState.action === "connect_identity_provider";
      const providerName = authState.providerId ?? "identity provider";
      return {
        title: "Authentication Required",
        description: isIdentityProviderConnect ? (
          `Connect ${providerName}. This deployment can then request the downstream credential for "${authState.catalogName}".`
        ) : (
          <>
            No credentials found for &ldquo;{authState.catalogName}&rdquo;. Set
            up your credentials to use this tool.
          </>
        ),
        buttonText: isIdentityProviderConnect
          ? `Connect ${providerName}`
          : "Set up credentials",
        buttonUrl: authState.actionUrl,
        onAction: isIdentityProviderConnect ? undefined : onInstall,
        openInNewTab: !isIdentityProviderConnect,
      };
    }
    default:
      return null;
  }
}

function resolveAuthActions(params: {
  authState: ToolAuthState | null;
  onInstallMcp?: (catalogId: string) => void;
  onReauthMcp?: (catalogId: string, serverId: string) => void;
}): { onInstall?: () => void; onReauth?: () => void } {
  const { authState, onInstallMcp, onReauthMcp } = params;

  if (authState?.kind === "auth-expired") {
    const { catalogId, serverId } = authState;
    return {
      onReauth:
        onReauthMcp && catalogId && serverId
          ? () => onReauthMcp(catalogId, serverId)
          : undefined,
    };
  }

  if (authState?.kind === "auth-required") {
    const { catalogId } = authState;
    return {
      onInstall:
        isInstallAuthAction(authState.action) && onInstallMcp && catalogId
          ? () => onInstallMcp(catalogId)
          : undefined,
    };
  }

  return {};
}
