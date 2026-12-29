"use client";

import { useSettingsSidebarGroups } from "@/app/settings/settings-tabs";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { Section, SectionStack } from "@/components/kit/section";
import { SetupSteps } from "@/components/kit/setup-steps";
import { Skeleton } from "@/components/kit/skeleton";
import { Truncate } from "@/components/kit/truncate";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { cn } from "@/lib/utils/tailwind";
import { useWorkspaceSetupSteps } from "./_parts/workspace-setup";

/**
 * The Settings area's first page: what is left to set up, then every
 * settings page the reader may open, grouped as in the sidebar, each with
 * what it sets.
 */
export default function NextSettingsOverviewPage() {
  usePageTitle("Settings");
  const setupSteps = useWorkspaceSetupSteps();
  const groups = useSettingsSidebarGroups();
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title="Settings" />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <SectionStack>
          {setupSteps && <SetupSteps steps={setupSteps} />}
          {groups.length === 0 ? (
            <Skeleton className="h-64 w-full" />
          ) : (
            groups.map((group) => (
              <Section key={group.label} title={group.label}>
                <RowList>
                  {group.rows.map((row) => (
                    <RowListItem
                      key={row.href}
                      href={row.href}
                      icon={<row.Icon />}
                      title={row.label}
                      description={<Truncate>{row.summary}</Truncate>}
                    />
                  ))}
                </RowList>
              </Section>
            ))
          )}
        </SectionStack>
      </div>
    </div>
  );
}
