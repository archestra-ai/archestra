"use client";

import { useEffect, useState } from "react";
import { subscriptionKindOfCredential } from "@/app/llm/model-providers/_parts/subscription-offers";
import { Button } from "@/components/kit/button";
import { Dialog } from "@/components/kit/dialog";
import type { LlmProviderApiKeyResponse } from "@/components/llm-provider-api-key-form";
import {
  DeleteApiKeyDescription,
  PROVIDER_KEY_CONFIRM_DELAY_MS,
  useLlmProviderKeyDependents,
} from "@/components/llm-provider-key-delete";
import { useDeleteLlmProviderApiKey } from "@/lib/llm-provider-api-keys.query";
import { githubOrganizationLabel } from "@/lib/organization-subscription";

/**
 * Asks before a provider key is deleted, or a subscription or plan is
 * disconnected, and names what goes with it: the virtual keys and OAuth
 * clients that use only this key, and knowledge base jobs set to it. The
 * confirm waits for those lists and then 3 seconds more, so they get read.
 *
 * The kit's ConfirmDialog takes one sentence; these lists need a body, so
 * this draws the same shape on the kit Dialog.
 */
export function RemoveKeyDialog({
  apiKey,
  onOpenChange,
  onRemoved,
}: {
  /** The key to remove; null while closed. */
  apiKey: LlmProviderApiKeyResponse | null;
  onOpenChange: (open: boolean) => void;
  onRemoved?: () => void;
}) {
  const open = apiKey !== null;
  const dependents = useLlmProviderKeyDependents({
    keyId: apiKey?.id ?? null,
    enabled: open,
  });
  const deleteMutation = useDeleteLlmProviderApiKey();
  const isPlan = apiKey?.isGithubAppKey === true;
  // A subscription is connected, not configured: removing it disconnects.
  const disconnecting =
    !!apiKey && (isPlan || subscriptionKindOfCredential(apiKey) !== null);
  const { armed, secondsLeft } = useArming(open, PROVIDER_KEY_CONFIRM_DELAY_MS);
  const confirmLabel = disconnecting ? "Disconnect" : "Delete";
  const blocked = dependents.isLoading || !armed || deleteMutation.isPending;

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={
        disconnecting
          ? `Disconnect ${apiKey?.name}?`
          : `Delete ${apiKey?.name}?`
      }
      size="md"
      hideClose
      footer={
        <>
          <Button type="button" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={blocked}
            onClick={async (event) => {
              if (event.detail > 1 || !apiKey || blocked) return;
              try {
                await deleteMutation.mutateAsync({
                  id: apiKey.id,
                  kind: isPlan
                    ? "plan"
                    : disconnecting
                      ? "subscription"
                      : "key",
                });
                onOpenChange(false);
                onRemoved?.();
              } catch {
                // The mutation shows its own error.
              }
            }}
          >
            {deleteMutation.isPending
              ? disconnecting
                ? "Disconnecting…"
                : "Deleting…"
              : armed
                ? confirmLabel
                : `${confirmLabel} (${secondsLeft})`}
          </Button>
        </>
      }
    >
      <DeleteApiKeyDescription
        apiKey={apiKey}
        isSubscription={disconnecting}
        githubAppOrganization={
          apiKey && isPlan
            ? (githubOrganizationLabel(apiKey) ?? "the organization")
            : null
        }
        knowledgeBaseUsages={dependents.knowledgeBaseUsages}
        virtualKeys={dependents.virtualKeys}
        oauthClients={dependents.oauthClients}
        isLoading={dependents.isLoading}
      />
    </Dialog>
  );
}

/**
 * Counts `delayMs` down from when `open` turns on; `armed` is false from the
 * first render until then. The same countdown as the kit ConfirmDialog.
 */
function useArming(open: boolean, delayMs: number) {
  const [left, setLeft] = useState(Math.ceil(delayMs / 1000));
  const [armed, setArmed] = useState(delayMs <= 0);
  useEffect(() => {
    setArmed(delayMs <= 0);
    setLeft(Math.ceil(delayMs / 1000));
    if (!open || delayMs <= 0) return;
    const endsAt = Date.now() + delayMs;
    const timer = window.setInterval(() => {
      const next = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
      setLeft(next);
      if (next === 0) {
        setArmed(true);
        window.clearInterval(timer);
      }
    }, 250);
    return () => window.clearInterval(timer);
  }, [open, delayMs]);
  return { armed, secondsLeft: left };
}
