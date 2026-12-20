"use client";

import { RowList, RowListAdd } from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { Tooltip } from "@/components/kit/tooltip";
import type { LlmProviderApiKeyResponse } from "@/components/llm-provider-api-key-form";
import { SubscriptionBrandIcon } from "@/components/subscription-brand-icon";
import {
  githubOrganizationLabel,
  organizationSubscriptionName,
} from "@/lib/organization-subscription";
import { ConnectionRow } from "./connection-row";

const COPILOT_ICON = (
  <SubscriptionBrandIcon
    kind="github-copilot"
    provider="github-copilot"
    size={16}
  />
);

/**
 * GitHub Copilot paid by a GitHub organization, one row per organization,
 * connected through a GitHub App. Each organization has its own plan,
 * billing and models, so "+ Connect" at the foot adds another. With none
 * connected the list is only that row.
 */
export function EnterprisePlansSection({
  planName,
  plans,
  loading,
  canConnect,
  manageReason,
  disconnectReason,
  onConnect,
  onManage,
  onReconnect,
  onDisconnect,
}: {
  /** The plan's name, as set under Settings > LLM. */
  planName: string;
  /** The organization's GitHub App keys. */
  plans: LlmProviderApiKeyResponse[];
  loading: boolean;
  /** Holds llmProviderApiKey:create. */
  canConnect: boolean;
  manageReason: (plan: LlmProviderApiKeyResponse) => string | null;
  disconnectReason: (plan: LlmProviderApiKeyResponse) => string | null;
  onConnect: () => void;
  onManage: (plan: LlmProviderApiKeyResponse) => void;
  onReconnect: (plan: LlmProviderApiKeyResponse) => void;
  onDisconnect: (plan: LlmProviderApiKeyResponse) => void;
}) {
  const none = plans.length === 0;
  const refused = canConnect
    ? null
    : "You need permission to add provider keys";
  // With plans connected, someone who can't add keys has nothing to add;
  // with none, the row stays so the section says what it is for.
  const add =
    none || canConnect ? (
      <Tooltip content={refused}>
        <RowListAdd
          data-testid={none ? undefined : "copilot-plan-connect-another"}
          aria-disabled={refused ? true : undefined}
          icon={none ? COPILOT_ICON : undefined}
          onClick={refused ? undefined : onConnect}
        >
          {none ? `Connect ${planName}` : "Connect another GitHub organization"}
        </RowListAdd>
      </Tooltip>
    ) : undefined;

  return (
    <Section title="Enterprise plans">
      {loading ? (
        <RowList>
          <div className="flex min-h-12 items-center gap-3 px-4">
            <Skeleton className="size-4" />
            <Skeleton className="h-4 w-48" />
          </div>
        </RowList>
      ) : (
        <RowList add={add}>
          {plans.map((plan) => (
            <ConnectionRow
              key={plan.id}
              icon={COPILOT_ICON}
              name={organizationSubscriptionName(plan, planName)}
              note={
                plan.requiresReauthentication
                  ? "GitHub refused the App. Its installation or private key changed."
                  : `Billed to ${githubOrganizationLabel(plan) ?? "the organization"}`
              }
              status={plan.requiresReauthentication ? "reconnect" : "connected"}
              loading={false}
              onConnect={() => onReconnect(plan)}
              manage={{
                onClick: () => onManage(plan),
                reason: manageReason(plan),
              }}
              disconnect={{
                reason: disconnectReason(plan),
                onClick: () => onDisconnect(plan),
              }}
            />
          ))}
        </RowList>
      )}
    </Section>
  );
}
