"use client";

import { useNavPermissionMap } from "@/app/_parts/use-settings-area-access";
import {
  type SettingsPage,
  useSettingsNav,
} from "@/app/_parts/use-settings-nav";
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
 * The Settings area's first page: what is left to set up, then what the
 * sidebar lists beside it, each with what it holds. An always open sidebar
 * row (General) is a section of its pages here.
 */
export default function NextSettingsOverviewPage() {
  usePageTitle("All settings");
  const setupSteps = useWorkspaceSetupSteps();
  const permissionMap = useNavPermissionMap();
  const sections = useSettingsNav(permissionMap ?? {}).flatMap(toSections);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title="All settings" />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <SectionStack>
          {setupSteps && <SetupSteps steps={setupSteps} />}
          {!permissionMap ? (
            <Skeleton className="h-64 w-full" />
          ) : (
            sections.map((section) => (
              <Section key={section.title} title={section.title}>
                <RowList>
                  {section.rows.map((row) => (
                    <RowListItem
                      key={row.url}
                      href={row.url}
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

// === Internal helpers

type OverviewRow = Pick<SettingsPage, "label" | "url" | "Icon" | "summary">;

function toSections(
  group: ReturnType<typeof useSettingsNav>[number],
): { title: string; rows: OverviewRow[] }[] {
  if (group.alwaysOpen) {
    return group.rows.map((row) => ({ title: row.label, rows: row.pages }));
  }
  return [
    {
      title: group.label,
      rows: group.rows.map((row) => ({
        label: row.label,
        url: row.pages[0].url,
        Icon: row.icon,
        summary: row.summary ?? "",
      })),
    },
  ];
}
