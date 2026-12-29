"use client";

import { useMemo } from "react";
import { useNavPermissionMap } from "@/app/_parts/use-settings-area-access";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { Section, SectionStack } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { Truncate } from "@/components/kit/truncate";
import { useConnectNavigation } from "@/lib/hooks/use-connect-navigation";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { cn } from "@/lib/utils/tailwind";
import { visibleStudioOverviewGroups } from "./_parts/studio-overview-groups";

/**
 * The Studio area's first page: what Archestra does, grouped by the job,
 * each part with what it does and a link to where it is set up. Only the
 * parts the reader may open are listed.
 */
export default function NextStudioOverviewPage() {
  usePageTitle("Studio");
  const permissionMap = useNavPermissionMap();
  const { visible: showConnect } = useConnectNavigation();
  const groups = useMemo(
    () =>
      permissionMap
        ? visibleStudioOverviewGroups(permissionMap, { showConnect })
        : null,
    [permissionMap, showConnect],
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title="Studio" />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <SectionStack>
          {groups === null ? (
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
