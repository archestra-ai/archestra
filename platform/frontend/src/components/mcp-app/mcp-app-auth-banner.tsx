"use client";

import { Check, ExternalLink, KeyRound, X } from "lucide-react";
import { type RefObject, useEffect, useId } from "react";
import type { AuthErrorToolProps } from "@/components/chat/auth-error-tool";
import { McpInstallDialogs } from "@/components/chat/mcp-install-dialogs";
import { resolveToolAuthPrompt } from "@/components/chat/tool-auth-prompt";
import { Button } from "@/components/ui/button";
import {
  InlineNotice,
  InlineNoticeBody,
  InlineNoticeText,
} from "@/components/ui/inline-notice";
import type { ToolAuthState } from "@/lib/chat/mcp-error-ui";
import { useMcpInstallOrchestrator } from "@/lib/mcp/mcp-install-orchestrator.hook";
import { cn } from "@/lib/utils/tailwind";

/**
 * Host-side notice for an MCP App whose tool call failed because its
 * connection has no usable credentials. Rendered OUTSIDE the sandboxed iframe,
 * so it works for every app, including one that only prints the error text.
 *
 * It says what the chat's tool card says for the same error, and its button
 * opens the same registry dialog on this page (`resolveToolAuthPrompt`). Only
 * the frame differs: an inline notice above the app. When the user cannot fix
 * the credential themselves, it has no button and says who can.
 *
 * Stays mounted from the app's first refusal, with or without a notice, so
 * that `openInPlaceRef` can open the same dialog when the app itself asks to
 * open the refusal's link.
 */
export function McpAppAuthBanner({
  notice,
  onDismiss,
  onCredentialsSaved,
  openInPlaceRef,
}: {
  notice: McpAppAuthNotice | null;
  onDismiss: () => void;
  /**
   * Called once a dialog opened here, or by the app's own link, has saved new
   * credentials.
   */
  onCredentialsSaved: () => void;
  /**
   * Set to a function that opens the dialog for a refusal, as the notice's
   * button does. It returns false when that needs a page of its own (an
   * identity-provider sign-in, or a link without a connection to open).
   */
  openInPlaceRef?: RefObject<((target: McpAppAuthNotice) => boolean) | null>;
}) {
  // Mounted only after a refusal, so the registry data the orchestrator loads
  // is fetched only when there has been something to fix.
  const orchestrator = useMcpInstallOrchestrator({ onCredentialsSaved });
  const messageId = useId();
  const promptFor = (target: McpAppAuthNotice) =>
    resolveToolAuthPrompt({
      toolName: target.toolName,
      authState: target.authState,
      connectedCatalogIds: orchestrator.connectedCatalogIds,
      onInstallMcp: orchestrator.triggerInstallByCatalogId,
      onReauthMcp: orchestrator.triggerReauthByCatalogIdAndServerId,
      surface: "mcp-app",
    });

  useEffect(() => {
    if (!openInPlaceRef) return;
    openInPlaceRef.current = (target) => {
      const action = promptFor(target)?.onAction;
      action?.();
      return action != null;
    };
    return () => {
      openInPlaceRef.current = null;
    };
  });

  const prompt = notice ? promptFor(notice) : null;
  const resolved = prompt?.variant === "success";

  return (
    <>
      {prompt && (
        <InlineNotice
          variant={resolved ? "success" : "warning"}
          // A full-width strip above the app, so the app stays usable under
          // it. The inline card hides its hover controls (reload, fullscreen)
          // while this marker is present, so they never cover its buttons.
          data-mcp-app-auth-notice=""
          className="m-2"
        >
          {resolved ? <Check /> : <KeyRound />}
          <InlineNoticeBody>
            <span className="font-medium">{prompt.title}</span>
            <InlineNoticeText id={messageId}>
              {prompt.description}
            </InlineNoticeText>
          </InlineNoticeBody>
          {/* In a narrow app, the buttons take their own row below the text.
              A lone Dismiss stays beside the text. */}
          <div
            className={cn(
              "ml-auto flex shrink-0 items-center gap-2",
              hasPromptAction(prompt) &&
                "@max-lg:basis-full @max-lg:justify-end",
            )}
          >
            <PromptAction prompt={prompt} describedBy={messageId} />
            <Button
              variant="ghost"
              size="icon-xs"
              className="text-muted-foreground"
              onClick={onDismiss}
              aria-label="Dismiss"
            >
              <X />
            </Button>
          </div>
        </InlineNotice>
      )}
      <McpInstallDialogs orchestrator={orchestrator} />
    </>
  );
}

type McpAppAuthNotice = { toolName: string; authState: ToolAuthState };

/**
 * The card's action as a notice button: in place when the orchestrator can
 * open its dialog, else a link to the registry page that does.
 */
function PromptAction({
  prompt,
  describedBy,
}: {
  prompt: AuthErrorToolProps;
  describedBy: string;
}) {
  const { buttonText, buttonUrl, onAction, openInNewTab = true } = prompt;
  if (!hasPromptAction(prompt)) return null;
  if (onAction) {
    return (
      <Button
        size="xs"
        variant="outline"
        aria-describedby={describedBy}
        onClick={onAction}
      >
        <span>{buttonText}</span>
      </Button>
    );
  }
  return (
    <Button size="xs" variant="outline" asChild>
      <a
        href={buttonUrl}
        target={openInNewTab ? "_blank" : undefined}
        rel={openInNewTab ? "noopener noreferrer" : undefined}
        aria-describedby={describedBy}
      >
        <ExternalLink />
        <span>{buttonText}</span>
      </a>
    </Button>
  );
}

/** Whether the prompt has a fix the user can start from the notice. */
function hasPromptAction(prompt: AuthErrorToolProps): boolean {
  return Boolean(prompt.buttonText && (prompt.onAction || prompt.buttonUrl));
}
