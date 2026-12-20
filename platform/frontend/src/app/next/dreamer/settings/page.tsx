"use client";

import {
  useDreamerRepoAccess,
  useDreamerSettings,
} from "@/app/dreamer/_parts/dreamer.query";
import { LoadError } from "@/components/kit/load-error";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
} from "@/components/kit/page-header";
import { SectionStack } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { SettingsForm } from "./_parts/settings-form";

/**
 * Nocturne's settings, a page of their own (the old page's Settings tab):
 * the LLM key and model of each step of a run, the Miner's batching and the
 * thresholds; for admins, the repository access and deleting all runs data.
 */
export default function NextDreamerSettingsPage() {
  usePageTitle("Nocturne settings");
  const settings = useDreamerSettings();
  const { data: admin } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const access = useDreamerRepoAccess({ enabled: !!admin });
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar back={{ label: "Nocturne", href: "/next/dreamer" }} />
      <div className={PAGE_COLUMN_CLASS}>
        <SectionStack>
          <PageTitle title="Settings" />
          {settings.isLoadingError ? (
            <LoadError
              title="Couldn't load the settings"
              onRetry={() => void settings.refetch()}
            />
          ) : !settings.data || (admin && access.isPending) ? (
            <>
              <Skeleton className="h-64 w-full" />
              <Skeleton className="h-48 w-full" />
            </>
          ) : (
            <>
              {access.isLoadingError && (
                <LoadError
                  variant="inline"
                  title="Couldn't load the repository access"
                  onRetry={() => void access.refetch()}
                />
              )}
              <SettingsForm
                settings={settings.data}
                access={admin ? (access.data ?? null) : null}
                admin={!!admin}
              />
            </>
          )}
        </SectionStack>
      </div>
    </div>
  );
}
