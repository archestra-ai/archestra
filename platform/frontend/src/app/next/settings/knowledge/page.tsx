// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

"use client";

import { ErrorBoundary } from "@/app/_parts/error-boundary";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { SectionStack } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { SmallTeamTierBanner } from "@/components/small-team-tier-banner";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useModelsWithApiKeys } from "@/lib/llm-models.query";
import { useAvailableLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useOrganization } from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import { KnowledgeSettingsForm } from "./_parts/knowledge-settings-form";

/**
 * Knowledge settings: the models that embed, rerank and read documents,
 * search tuning, and the connector types the deployment offers.
 */
export default function NextKnowledgeSettingsPage() {
  usePageTitle("Knowledge");
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title="Knowledge" />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <ErrorBoundary>
          <KnowledgeSettings />
        </ErrorBoundary>
      </div>
    </div>
  );
}

// === Internal helpers

function KnowledgeSettings() {
  const { data: canEdit } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const { data: session } = useSession();
  const organization = useOrganization();
  const apiKeys = useAvailableLlmProviderApiKeys({ toastOnError: false });
  // The embedding models' keys, which the form also reads; loaded here so a
  // failure shows as the page's load error.
  const embeddingCatalog = useModelsWithApiKeys({
    toastOnError: false,
    embedding: true,
    includeAssignments: false,
  });

  const failed =
    organization.isError ||
    apiKeys.isLoadingError ||
    embeddingCatalog.isLoadingError;

  const top = (
    <>
      <SmallTeamTierBanner />
      {canEdit === false && (
        <Notice tone="info">
          Your role can&apos;t change organization settings.
        </Notice>
      )}
    </>
  );
  if (organization.data && apiKeys.data && !failed) {
    return (
      <KnowledgeSettingsForm
        top={top}
        organization={organization.data}
        apiKeys={apiKeys.data}
        canEdit={canEdit === true}
        sessionUserId={session?.user.id ?? null}
      />
    );
  }
  return (
    <SectionStack>
      {top}
      {failed ? (
        <LoadError
          title="Couldn't load your knowledge settings"
          error={organization.error ?? apiKeys.error ?? embeddingCatalog.error}
          onRetry={() => {
            void organization.refetch();
            void apiKeys.refetch();
            void embeddingCatalog.refetch();
          }}
        />
      ) : (
        <>
          <Skeleton className="h-48 w-full" />
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-24 w-full" />
        </>
      )}
    </SectionStack>
  );
}
