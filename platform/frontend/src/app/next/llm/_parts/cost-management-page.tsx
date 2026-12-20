"use client";

import { requiredPagePermissionsMap } from "@archestra/shared/access-control";
import { Lock } from "lucide-react";
import type { ReactNode } from "react";
import { ClientRedirect } from "@/components/client-redirect";
import { EmptyCard } from "@/components/kit/empty-card";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import type { PageTabsProps } from "@/components/kit/tabs";
import { usePermissionMap } from "@/lib/auth/auth.query";
import { useTeamLimitAccess } from "@/lib/limits-access";
import { cn } from "@/lib/utils/tailwind";

export const LIMITS_HREF = "/next/llm/limits";
export const COST_EXPORTS_HREF = "/next/llm/cost-exports";

export type CostManagementTab = "overview" | "exports";

/**
 * One of Cost Management's two pages: Overview (the limits) and FinOps
 * Export, each its own URL beside the old ones. Only the pages the reader
 * may open are tabs, and none when that is one. A reader who may not open
 * this page is sent to the other, as the sidebar does; a reader of neither
 * is told so. Nothing below the bar renders until the permissions are in.
 */
export function CostManagementPage({
  tab,
  actions,
  children,
}: {
  tab: CostManagementTab;
  /** The page's own buttons; left out while it is not allowed. */
  actions?: ReactNode;
  children: ReactNode;
}) {
  const access = useCostManagementAccess();
  const allowedHere = access?.[tab];
  const other: CostManagementTab = tab === "overview" ? "exports" : "overview";

  if (access && !allowedHere && access[other]) {
    return <ClientRedirect to={HREFS[other]} />;
  }

  const tabs: PageTabsProps | undefined =
    access?.overview && access.exports
      ? {
          "aria-label": "Cost Management",
          value: tab,
          items: [
            { value: "overview", label: "Overview", href: LIMITS_HREF },
            {
              value: "exports",
              label: "FinOps Export",
              href: COST_EXPORTS_HREF,
            },
          ],
        }
      : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="Cost Management"
        tabs={tabs}
        actions={allowedHere ? actions : undefined}
      />
      <div
        className={cn(
          PAGE_COLUMN_CLASS,
          "flex min-h-0 flex-1 flex-col gap-8 pt-8",
        )}
      >
        {access === null ? null : allowedHere ? (
          children
        ) : (
          <EmptyCard
            icon={Lock}
            title="You don't have access to Cost Management"
            description="Ask an admin if you need to see limits or cost exports."
          />
        )}
      </div>
    </div>
  );
}

// ===

const HREFS: Record<CostManagementTab, string> = {
  overview: LIMITS_HREF,
  exports: COST_EXPORTS_HREF,
};

/**
 * Which of the two pages the reader may open, as the old pages decide it:
 * Limits also opens to a team admin, who sees their teams' limits. Null
 * until both answers are in.
 */
function useCostManagementAccess(): Record<CostManagementTab, boolean> | null {
  const pageMap = usePermissionMap(requiredPagePermissionsMap);
  const limitsAccess = useTeamLimitAccess();
  if (!pageMap || limitsAccess.isPending) return null;
  return {
    overview: Boolean(pageMap["/llm/limits"] || limitsAccess.canRead),
    exports: Boolean(pageMap["/llm/cost-exports"]),
  };
}
