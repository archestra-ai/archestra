"use client";

import { useOpenAppaSetupState } from "@/app/openappa/_parts/use-openappa-setup-state";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { SectionStack } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useGuardrailsDeployment } from "@/lib/guardrails-deployment.query";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { cn } from "@/lib/utils/tailwind";
import { GitSyncSection } from "./_parts/git-sync-section";
import { GuardrailsSettingsForm } from "./_parts/settings-form";

/**
 * Guardrails settings: the mode tool calls are checked in, who answers
 * approvals, the models OpenAPPA asks, other clients, and the repository the
 * policy syncs with. Edited in place; the save bar saves them together. Git
 * sync acts at once, in its own dialogs.
 */
export default function NextGuardrailsSettingsPage() {
  usePageTitle("Guardrails");
  const openappaEnabled = useFeature("openappaEnabled");
  const deployment = useGuardrailsDeployment({ poll: true });
  const { isFresh } = useOpenAppaSetupState();
  const { data: canManage } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const active = deployment.data?.featureEnabled === true;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title="Guardrails" />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8 pb-16")}>
        {openappaEnabled === false ? (
          <Notice tone="info">Guardrails are turned off on this server.</Notice>
        ) : deployment.data ? (
          <GuardrailsSettingsForm
            deployment={deployment.data}
            canEdit={canManage === true && active}
            isFresh={isFresh}
            notice={
              !canManage ? (
                <Notice tone="info">
                  Your role can't change organization settings.
                </Notice>
              ) : (
                !active && (
                  <Notice tone="info">
                    Guardrails aren't active on this deployment, so these
                    settings can't be changed.
                  </Notice>
                )
              )
            }
          >
            <GitSyncSection />
          </GuardrailsSettingsForm>
        ) : deployment.isError ? (
          <LoadError
            title="Couldn't load Guardrails settings"
            error={deployment.error}
            onRetry={() => void deployment.refetch()}
          />
        ) : (
          <SectionStack>
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-24 w-full" />
          </SectionStack>
        )}
      </div>
    </div>
  );
}
