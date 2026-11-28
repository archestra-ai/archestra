"use client";

import { Suspense, useEffect, useState } from "react";
import { AuthCallbackLayout } from "@/components/auth-callback-layout";
import { trackEvent } from "@/lib/analytics";
import { useHandleOAuthCallback } from "@/lib/auth/oauth.query";
import {
  clearCallbackProcessing,
  clearInstallContext,
  clearOAuthPendingChatResume,
  clearOAuthReturnUrl,
  clearReauthContext,
  getOAuthEnvironmentValues,
  getOAuthIsFirstInstallation,
  getOAuthMcpServerId,
  getOAuthReturnUrl,
  getOAuthScope,
  getOAuthServerType,
  getOAuthState,
  getOAuthTeamId,
  getOAuthUserConfigValues,
  isCallbackProcessed,
  markCallbackProcessing,
  setOAuthInstallationCompleteCatalogId,
  setOAuthInstallChatResume,
  setOAuthReauthChatResume,
} from "@/lib/auth/oauth-session";
import {
  useInstallMcpServer,
  useReauthenticateMcpServer,
} from "@/lib/mcp/mcp-server.query";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { replaceBrowserUrl } from "@/lib/utils/browser-redirect";
import {
  buildOAuthCallbackPayload,
  extractOAuthCallbackParams,
  getInstallFailureErrorState,
  getOAuthCallbackErrorState,
  type OAuthCallbackErrorState,
  toInternalReturnPath,
} from "./oauth-callback.utils";
import { OAuthCallbackStatus } from "./oauth-callback-status";

function OAuthCallbackContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const installMutation = useInstallMcpServer();
  const reauthMutation = useReauthenticateMcpServer();
  const callbackMutation = useHandleOAuthCallback();
  const [callbackError, setCallbackError] =
    useState<OAuthCallbackErrorState | null>(null);
  const [errorReturnPath, setErrorReturnPath] = useState<string | null>(null);

  useEffect(() => {
    const handleOAuthCallback = async () => {
      const { code, error, errorDescription, state, iss } =
        extractOAuthCallbackParams(searchParams);

      const initialError = getOAuthCallbackErrorState({
        code,
        error,
        errorDescription,
        state,
        expectedState: getOAuthState(),
      });

      if (initialError) {
        if (error) {
          // The provider bounced the user back without a code — the user
          // denied access or the provider refused (e.g. "access_denied").
          trackEvent("mcp_server_installation_cancelled", { reason: error });
        }
        // Remember where the flow started so the error card can send the
        // user back there instead of always to the registry.
        setErrorReturnPath(
          toInternalReturnPath(getOAuthReturnUrl(), window.location.origin),
        );
        setCallbackError(initialError);
        return;
      }

      if (!code || !state) {
        return;
      }

      // Prevent duplicate processing (persists across React Strict Mode remounts)
      if (isCallbackProcessed(code, state)) {
        return;
      }
      markCallbackProcessing(code, state);

      try {
        // Exchange authorization code for access token
        const { catalogId, name, secretId } =
          await callbackMutation.mutateAsync(
            buildOAuthCallbackPayload({ code, state, iss }),
          );

        // Check if this is a re-authentication flow
        const mcpServerId = getOAuthMcpServerId();

        if (mcpServerId) {
          // Re-authentication: update existing server with new secret
          const returnUrl = getOAuthReturnUrl();

          await reauthMutation.mutateAsync({
            id: mcpServerId,
            secretId,
            name,
          });

          clearCallbackProcessing(code, state);
          clearReauthContext();
          clearOAuthReturnUrl();

          // Redirect back to where the user was. Chat conversations get a
          // full-page replace so the queued resume message is picked up on
          // mount; other pages get a client-side replace so the success
          // toast survives the navigation.
          if (returnUrl) {
            if (setOAuthReauthChatResume({ returnUrl, serverName: name })) {
              replaceBrowserUrl(returnUrl);
              return;
            }
            const returnPath = toInternalReturnPath(
              returnUrl,
              window.location.origin,
            );
            if (returnPath) {
              router.replace(returnPath);
              return;
            }
          }
        } else {
          // New installation flow
          const teamId = getOAuthTeamId();
          const scope = getOAuthScope() ?? (teamId ? "team" : "personal");
          const serverType = getOAuthServerType();
          const environmentValues = getOAuthEnvironmentValues();
          const userConfigValues = getOAuthUserConfigValues();

          // Install the MCP server with the secret reference
          const installResult = await installMutation.mutateAsync({
            name,
            catalogId,
            secretId,
            scope,
            ...(scope === "team" && teamId ? { teamId } : {}),
            // For local servers: include environment values collected before OAuth redirect
            ...(serverType === "local" &&
              environmentValues && { environmentValues }),
            ...(serverType === "local" &&
              userConfigValues && { userConfigValues }),
          });

          // The sign-in worked and the install did not. The mutation reports
          // that in its result, not by throwing: stay here and say why, since
          // going back would look like nothing happened.
          if (installResult.errorMessage) {
            clearCallbackProcessing(code, state);
            clearInstallContext();
            clearOAuthPendingChatResume();
            setErrorReturnPath(
              toInternalReturnPath(getOAuthReturnUrl(), window.location.origin),
            );
            setCallbackError(
              getInstallFailureErrorState({
                serverName: name,
                reason: installResult.errorMessage,
              }),
            );
            return;
          }

          const isFirstInstallation = getOAuthIsFirstInstallation();
          const returnUrl = getOAuthReturnUrl();

          clearCallbackProcessing(code, state);
          clearInstallContext();
          clearOAuthReturnUrl();

          // If the install was started from inside a chat conversation, return
          // the user there (and queue the conversation to continue). The
          // full-page replace lets the chat pick up the queued message on
          // mount.
          if (
            returnUrl &&
            setOAuthInstallChatResume({ returnUrl, serverName: name })
          ) {
            replaceBrowserUrl(returnUrl);
            return;
          }

          // Otherwise return to the page the install was started from,
          // falling back to the registry. Only registry pages consume the
          // assignments-dialog flag, so it is only set when landing there.
          const returnPath = toInternalReturnPath(
            returnUrl,
            window.location.origin,
          );
          const destination = returnPath ?? "/mcp/registry";
          if (isFirstInstallation && destination.startsWith("/mcp/registry")) {
            setOAuthInstallationCompleteCatalogId(catalogId);
          }

          // The mutation's onSuccess handler will show the success toast
          router.replace(destination);
          return;
        }

        // Re-authentication without a stored return URL: fall back to the registry
        router.replace("/mcp/registry");
      } catch (error) {
        console.error("OAuth completion error:", error);
        clearOAuthPendingChatResume();
        const errorPath = toInternalReturnPath(
          getOAuthReturnUrl(),
          window.location.origin,
        );
        clearOAuthReturnUrl();
        // The mutation's onError handler will show the error toast.
        // Return to the page the flow started from (fallback: registry).
        router.replace(errorPath ?? "/mcp/registry");
      }
    };

    handleOAuthCallback();
  }, [
    searchParams,
    callbackMutation.mutateAsync,
    installMutation.mutateAsync,
    reauthMutation.mutateAsync,
    router.replace,
  ]);

  if (callbackError) {
    return (
      <AuthCallbackLayout>
        <OAuthCallbackStatus
          status="error"
          errorTitle={callbackError.title}
          errorDescription={callbackError.description}
          actionLabel={errorReturnPath ? "Go Back" : "Return to MCP Registry"}
          onAction={() => {
            clearOAuthReturnUrl();
            router.push(errorReturnPath ?? "/mcp/registry");
          }}
        />
      </AuthCallbackLayout>
    );
  }

  return (
    <AuthCallbackLayout>
      <OAuthCallbackStatus status="processing" phase="completing" />
    </AuthCallbackLayout>
  );
}

function LoadingFallback() {
  return (
    <AuthCallbackLayout>
      <OAuthCallbackStatus status="processing" phase="initializing" />
    </AuthCallbackLayout>
  );
}

export default function OAuthCallbackPage() {
  return (
    <Suspense fallback={<LoadingFallback />}>
      <OAuthCallbackContent />
    </Suspense>
  );
}
