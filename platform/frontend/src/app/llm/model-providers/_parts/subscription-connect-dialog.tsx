"use client";

import { SUBSCRIPTION_CREDENTIALS } from "@archestra/shared";
import { CreateLlmProviderApiKeyDialog } from "@/components/create-llm-provider-api-key-dialog";
import type { SubscriptionOffer } from "./subscription-offers";

/**
 * Signs a person in to one of their subscriptions, or again to one whose
 * sign-in expired. A subscription card's Connect and Reconnect open it,
 * wherever the card is shown.
 */
export function SubscriptionConnectDialog({
  offer,
  onOpenChange,
}: {
  offer: SubscriptionOffer;
  onOpenChange: (open: boolean) => void;
}) {
  const { connect } = SUBSCRIPTION_CREDENTIALS[offer.kind];
  return (
    <CreateLlmProviderApiKeyDialog
      open
      onOpenChange={onOpenChange}
      title={offer.credential ? `Reconnect ${offer.name}` : connect.signInTitle}
      description={connect.signInDescription}
      reconnectKeyId={offer.credential?.id}
      defaultValues={offer.defaultValues}
      allowedProviders={[offer.provider]}
      credentialMode="subscription"
    />
  );
}
