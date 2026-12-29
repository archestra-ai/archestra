"use client";

import { E2eTestId } from "@archestra/shared";
import type { SubscriptionOffer } from "@/app/llm/model-providers/_parts/subscription-offers";
import { RowList } from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import type { LlmProviderApiKeyResponse } from "@/components/llm-provider-api-key-form";
import { SubscriptionBrandIcon } from "@/components/subscription-brand-icon";
import { ConnectionRow } from "./connection-row";
import {
  personalSubscriptionStatus,
  subscriptionDisconnectReason,
} from "./key-rules";

/**
 * The subscriptions a person connects with their own vendor account (no API
 * key), one row each; Claude Code's row comes first when it applies.
 * Connecting is self-service, so the rows show even to someone who can't
 * read the organization's keys.
 */
export function SubscriptionsSection({
  offers,
  leadingRow,
  loading,
  loadError,
  currentUserId,
  manageReason,
  keyUsage,
  onConnect,
  onDisconnect,
  manageHref,
}: {
  offers: SubscriptionOffer[];
  leadingRow?: React.ReactNode;
  loading: boolean;
  /** The viewer's keys could not be read: rows offer Retry, not Connect. */
  loadError: { onRetry: () => void } | null;
  currentUserId: string | null | undefined;
  /** Why Manage is refused for this key, or null. */
  manageReason: (credential: LlmProviderApiKeyResponse) => string | null;
  keyUsage: (keyId: string) => string | null;
  onConnect: (offer: SubscriptionOffer) => void;
  onDisconnect: (credential: LlmProviderApiKeyResponse) => void;
  manageHref: (credential: LlmProviderApiKeyResponse) => string;
}) {
  if (offers.length === 0 && !leadingRow) return null;
  return (
    <div data-testid={E2eTestId.SubscriptionProviderCards}>
      <Section title="Subscriptions">
        <RowList>
          {leadingRow}
          {offers.map((offer) => {
            const { credential } = offer;
            const status = personalSubscriptionStatus({
              credential,
              loadFailed: loadError !== null,
            });
            return (
              <ConnectionRow
                key={offer.kind}
                testId={`${E2eTestId.SubscriptionProviderCard}-${offer.kind}`}
                icon={
                  <SubscriptionBrandIcon
                    kind={offer.kind}
                    provider={offer.provider}
                    size={16}
                  />
                }
                name={offer.name}
                note={
                  status === "error"
                    ? `Could not check your ${offer.name} subscription`
                    : status === "reconnect"
                      ? "Your sign-in expired or was revoked"
                      : undefined
                }
                status={status}
                loading={loading}
                onRetry={loadError?.onRetry}
                onConnect={() => onConnect(offer)}
                manage={
                  credential
                    ? {
                        href: manageHref(credential),
                        reason: manageReason(credential),
                      }
                    : undefined
                }
                disconnect={
                  credential
                    ? {
                        reason: subscriptionDisconnectReason({
                          credential,
                          currentUserId,
                          usage: keyUsage(credential.id),
                        }),
                        onClick: () => onDisconnect(credential),
                      }
                    : undefined
                }
              />
            );
          })}
        </RowList>
      </Section>
    </div>
  );
}
