"use client";

import { Plus } from "lucide-react";
import type { LlmProviderApiKeyResponse } from "@/components/llm-provider-api-key-form";
import { SubscriptionBrandIcon } from "@/components/subscription-brand-icon";
import { Card } from "@/components/ui/card";
import { PermissionButton } from "@/components/ui/permission-button";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  githubOrganizationLabel,
  organizationSubscriptionName,
} from "@/lib/organization-subscription";
import {
  SubscriptionCard,
  SubscriptionCardsSection,
} from "./subscription-provider-cards";

/**
 * Subscriptions an organization pays for, which members use without a seat of
 * their own: today, GitHub Copilot through a GitHub App on the organization.
 * The cards are the personal subscription cards, one per connected
 * organization, with the same states and actions. Each GitHub organization
 * has its own plan, billing and models, so someone who can add provider keys
 * also gets a card to connect another organization, such as another
 * organization of the same enterprise.
 */
export function OrganizationSubscriptionCards({
  name,
  credentials,
  isLoading,
  onConnect,
  onReconnect,
  onManage,
  onDisconnect,
  disconnectBlockedReason,
}: {
  /** The plan's name, as set under Settings → LLM → Model providers. */
  name: string;
  /** The organization's GitHub Copilot keys (GitHub App credentials). */
  credentials: LlmProviderApiKeyResponse[];
  isLoading: boolean;
  onConnect: () => void;
  onReconnect: (credential: LlmProviderApiKeyResponse) => void;
  onManage: (credential: LlmProviderApiKeyResponse) => void;
  onDisconnect: (credential: LlmProviderApiKeyResponse) => void;
  /** Why this key cannot be disconnected, or null when it can. */
  disconnectBlockedReason: (
    credential: LlmProviderApiKeyResponse,
  ) => string | null;
}) {
  const { data: canConnect } = useHasPermissions({
    llmProviderApiKey: ["create"],
  });
  return (
    <SubscriptionCardsSection
      id="organization-subscriptions-heading"
      heading="Enterprise plans"
      description="Connect your business account. Can be shared."
    >
      {credentials.length === 0 ? (
        <SubscriptionCard
          kind="github-copilot"
          provider="github-copilot"
          name={name}
          description="Connect your enterprise GitHub Copilot plan."
          isLoading={isLoading}
          status="not-connected"
          onConnect={onConnect}
          connectPermissions={{ llmProviderApiKey: ["create"] }}
        />
      ) : (
        credentials.map((credential) => (
          <SubscriptionCard
            key={credential.id}
            kind="github-copilot"
            provider="github-copilot"
            name={organizationSubscriptionName(credential, name)}
            description={
              credential.requiresReauthentication
                ? "GitHub refused the App. Its installation or private key changed. Reconnect it to use this plan."
                : `Your organization's Copilot plan is linked through a GitHub App. Usage is billed to ${githubOrganizationLabel(credential) ?? "the organization"}.`
            }
            isLoading={isLoading}
            status={
              credential.requiresReauthentication ? "reconnect" : "connected"
            }
            onConnect={() => onReconnect(credential)}
            manage={{
              onClick: () => onManage(credential),
              permissionScope: credential.id,
            }}
            disconnect={{
              permissions: { llmProviderApiKey: ["delete"] },
              permissionScope: credential.id,
              blockedReason: disconnectBlockedReason(credential),
              onClick: () => onDisconnect(credential),
            }}
          />
        ))
      )}
      {credentials.length > 0 && canConnect ? (
        <AddOrganizationCard onConnect={onConnect} />
      ) : null}
    </SubscriptionCardsSection>
  );
}

/**
 * An empty slot for one more GitHub organization: an action, not a plan, so
 * it states no connection status and looks like a place to add something.
 */
function AddOrganizationCard({ onConnect }: { onConnect: () => void }) {
  return (
    <Card
      className="gap-3 border-dashed border-muted-foreground/40 bg-transparent px-4 py-4 shadow-none"
      data-testid="copilot-plan-connect-another"
    >
      <div className="flex min-w-0 items-center gap-2">
        <SubscriptionBrandIcon
          kind="github-copilot"
          provider="github-copilot"
          size={20}
        />
        <span className="min-w-0 truncate font-medium">
          Add another GitHub organization
        </span>
      </div>
      <p className="text-sm text-muted-foreground">
        Each GitHub organization has its own Copilot plan, billing and models.
        Connect another one to use its plan too.
      </p>
      <div className="mt-auto flex justify-end pt-1">
        <PermissionButton
          permissions={{ llmProviderApiKey: ["create"] }}
          variant="outline"
          size="sm"
          onClick={onConnect}
        >
          <Plus className="h-4 w-4" />
          <span>Add organization</span>
        </PermissionButton>
      </div>
    </Card>
  );
}
