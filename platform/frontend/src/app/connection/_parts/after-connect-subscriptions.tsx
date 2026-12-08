"use client";

// The card under the connect band that offers the subscription a person
// already pays the agent's vendor for. Its status and buttons are those of the
// card Model Providers shows for that subscription, so its Connect, Manage and
// Disconnect open the same dialogs there and here. Agents without a
// subscription of their own get no card.

import {
  AGENT_CATALOG_NAMES,
  SUBSCRIPTION_CREDENTIALS,
  type SubscriptionCredentialKind,
} from "@archestra/shared";
import { useState } from "react";
import { ClaudeCodeSubscriptionCard } from "@/app/llm/model-providers/_parts/claude-code-subscription-card";
import { EditApiKeyDialog } from "@/app/llm/model-providers/_parts/edit-api-key-dialog";
import { SubscriptionConnectDialog } from "@/app/llm/model-providers/_parts/subscription-connect-dialog";
import {
  buildSubscriptionOffers,
  type SubscriptionOffer,
} from "@/app/llm/model-providers/_parts/subscription-offers";
import { PersonalSubscriptionCard } from "@/app/llm/model-providers/_parts/subscription-provider-cards";
import {
  SubscriptionDisconnectDialog,
  subscriptionDisconnectBlockedReason,
} from "@/components/account-subscription-controls";
import type { LlmProviderApiKeyResponse } from "@/components/llm-provider-api-key-form";
import { knowledgeBaseUsagesOf } from "@/components/llm-provider-key-delete";
import { SubscriptionBrandIcon } from "@/components/subscription-brand-icon";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useMyClaudeCodeAccount } from "@/lib/claude-code-account.query";
import { useFeature } from "@/lib/config/config.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useModelProviderCatalog } from "@/lib/integration-overrides";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useOrganization } from "@/lib/organization.query";
import type { ConnectClient } from "../clients";
import { AfterCard, TextButton } from "../connect-page-parts";

/**
 * Offers the agent's own subscription, the one its user most likely pays
 * for, and only that one. Renders nothing when there is none to offer: see
 * `useOwnSubscription`.
 */
export function AfterConnectSubscriptions({
  client,
  titleId,
  onClose,
}: {
  client: ConnectClient;
  titleId: string;
  onClose: () => void;
}) {
  const appName = useAppName();
  const { own, runtimeEnabled } = useOwnSubscription(client);
  if (!own) return null;

  return (
    <AfterCard
      titleId={titleId}
      // The title names the card in every state; the status row says which
      // state it is in.
      title={`Use your ${planOf(own)} subscription`}
      badge={
        <span aria-hidden className="inline-flex shrink-0">
          <SubscriptionBrandIcon
            kind={own.id === "claude" ? null : own.id}
            provider={own.id === "claude" ? "anthropic" : own.offer.provider}
            size={20}
          />
        </span>
      }
      // Named apart from the Close of the card above it.
      closeLabel="Close subscription card"
      onClose={onClose}
      text={cardText({ own, appName, runtimeEnabled })}
    >
      <div className="px-1 pt-1">
        {own.id === "claude" ? (
          <ClaudeCodeSubscriptionCard
            variant="embedded"
            canConnect={own.canConnect}
            name={own.name}
          />
        ) : (
          <VendorSubscriptionRow
            offer={own.offer}
            isLoading={own.isLoading}
            loadError={own.loadError}
          />
        )}
      </div>
    </AfterCard>
  );
}

/** Shows the card again once it was closed; nothing when it has nothing. */
export function ShowSubscriptionsLink({
  id,
  client,
  onClick,
}: {
  id: string;
  client: ConnectClient;
  onClick: () => void;
}) {
  const { own } = useOwnSubscription(client);
  if (!own) return null;
  return (
    <TextButton id={id} onClick={onClick}>
      {`Show your ${planOf(own)} subscription`}
    </TextButton>
  );
}

/**
 * The agent's own subscription, or null when there is none to offer: the
 * agent has none of its own, the admins turned it off, or it is Claude's and
 * Agent Runtime is off. Offered exactly when Model Providers shows its card.
 */
export function useOwnSubscription(client: ConnectClient) {
  const id = isListed(client.subscription) ? client.subscription : null;
  const runtimeEnabled = useFeature("agentRuntime") === true;
  const catalog = useModelProviderCatalog({ fresh: true });
  // The other subscriptions are provider keys: without the right to read
  // those, their state cannot be shown, so they are not offered.
  const { data: canReadKeys } = useHasPermissions({
    llmProviderApiKey: ["read"],
  });
  const userId = useSession()?.data?.user?.id;
  // Claude keeps an account of its own, and only agent runtimes use it.
  const claude = useMyClaudeCodeAccount(runtimeEnabled && id === "claude");
  const keys = useLlmProviderApiKeys({
    enabled: canReadKeys === true && id !== null && id !== "claude",
    // The card says so itself, with a Retry.
    toastOnError: false,
  });
  const found = (own: Own | null) => ({ own, runtimeEnabled });

  if (!id) return found(null);
  if (id === "claude") {
    if (!runtimeEnabled) return found(null);
    const state = claude.data?.state;
    const canConnect = catalog.canAddPersonalSubscription("anthropic");
    // An account already connected stays, so its owner can disconnect it.
    if (!canConnect && state !== "connected" && state !== "expired")
      return found(null);
    return found({
      id,
      name: catalog.personalSubscriptionLabel("anthropic"),
      canConnect,
    });
  }
  if (canReadKeys !== true) return found(null);
  if (
    !catalog.canAddPersonalSubscription(SUBSCRIPTION_CREDENTIALS[id].provider)
  )
    return found(null);
  const offer = buildSubscriptionOffers(
    (keys.data ?? []).filter((key) => key.userId === userId),
    { label: catalog.personalSubscriptionLabel },
  ).find((candidate) => candidate.kind === id);
  if (!offer) return found(null);
  return found({
    id,
    name: offer.name,
    offer,
    isLoading: keys.isPending,
    loadError: keys.isLoadingError
      ? { onRetry: () => void keys.refetch() }
      : null,
  });
}

// ===

/** The subscriptions an agent can have as its own. */
const LISTED = ["claude", "chatgpt", "github-copilot", "x-premium"] as const;

type SubscriptionId = (typeof LISTED)[number];

/** The agent's own subscription: Claude's account, or a vendor's key. */
type Own =
  | { id: "claude"; name: string; canConnect: boolean }
  | {
      id: Exclude<SubscriptionId, "claude"> & SubscriptionCredentialKind;
      name: string;
      offer: SubscriptionOffer;
      isLoading: boolean;
      /** The viewer's keys could not be read. */
      loadError: { onRetry: () => void } | null;
    };

function isListed(id: ConnectClient["subscription"]): id is SubscriptionId {
  return LISTED.some((listed) => listed === id);
}

/**
 * The maintained runtime whose agents can run on each vendor's subscription,
 * besides chat. Claude's card says its own in the Model Providers notice.
 */
const RUNTIME_NAMES: Record<Exclude<SubscriptionId, "claude">, string> = {
  chatgpt: AGENT_CATALOG_NAMES.codex,
  "github-copilot": AGENT_CATALOG_NAMES.copilot,
  "x-premium": AGENT_CATALOG_NAMES.grok,
};

/**
 * The status and buttons of the card Model Providers shows for a vendor's
 * subscription, with the dialogs its Connect, Reconnect, Manage and
 * Disconnect open there.
 */
function VendorSubscriptionRow({
  offer,
  isLoading,
  loadError,
}: {
  offer: SubscriptionOffer;
  isLoading: boolean;
  loadError: { onRetry: () => void } | null;
}) {
  const userId = useSession()?.data?.user?.id;
  const { data: organization } = useOrganization();
  // Its fetch may be the one that fails: the card says so, not a toast.
  const { data: keys } = useLlmProviderApiKeys({ toastOnError: false });
  const [connecting, setConnecting] = useState(false);
  const [managing, setManaging] = useState<LlmProviderApiKeyResponse | null>(
    null,
  );
  const [disconnecting, setDisconnecting] =
    useState<LlmProviderApiKeyResponse | null>(null);

  return (
    <>
      <PersonalSubscriptionCard
        variant="embedded"
        offer={offer}
        isLoading={isLoading}
        loadError={loadError}
        currentUserId={userId}
        onConnect={() => setConnecting(true)}
        onManage={setManaging}
        onDisconnect={setDisconnecting}
        disconnectBlockedReason={(credential) =>
          subscriptionDisconnectBlockedReason(
            knowledgeBaseUsagesOf(organization, credential.id),
          )
        }
      />
      {connecting && (
        <SubscriptionConnectDialog offer={offer} onOpenChange={setConnecting} />
      )}
      <EditApiKeyDialog
        apiKey={managing}
        existingKeys={keys}
        onClose={() => setManaging(null)}
      />
      {disconnecting && (
        <SubscriptionDisconnectDialog
          keyId={disconnecting.id}
          label={disconnecting.name}
          open
          onOpenChange={(open) => {
            if (!open) setDisconnecting(null);
          }}
        />
      )}
    </>
  );
}

/**
 * The plan a person pays for. Claude Code is the name of the agent, so its
 * plan reads "Claude".
 */
function planOf(own: Own) {
  return own.id === "claude" ? "Claude" : own.name;
}

/**
 * What the subscription is for. The title names it and the status row says
 * whether it is connected, so this line says only who can use it. Claude's
 * card leaves that to the Model Providers notice under the line ("only
 * Claude Code agent runtimes"), so its line says how it connects instead.
 */
function cardText(params: {
  own: Own;
  appName: string;
  runtimeEnabled: boolean;
}) {
  const { own, appName, runtimeEnabled } = params;
  if (own.id === "claude")
    return "You sign in with your Claude account, no API key needed.";
  const users = runtimeEnabled
    ? `Chat and ${RUNTIME_NAMES[own.id]} agents`
    : "Chat";
  return `${users} in ${appName} can use it, no API key needed.`;
}
