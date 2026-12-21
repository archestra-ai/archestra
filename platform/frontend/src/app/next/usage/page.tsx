"use client";

import { requiredPagePermissionsMap } from "@archestra/shared/access-control";
import { BookOpen, MoreHorizontal, Tag } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { UsageLayoutContext } from "@/app/usage/layout";
import CostExplorer from "@/app/usage/spend/cost-explorer";
import { Button } from "@/components/kit/button";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import { PageBar } from "@/components/kit/page-header";
import Link from "@/components/link";
import { usePermissionMap } from "@/lib/auth/auth.query";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import { usePageTitle } from "@/lib/hooks/use-page-title";

/**
 * Usage on /next: the kit's page bar (title; the time range the body puts
 * there, and a ⋯ menu with the links the old description held) over the old
 * page's own body, unchanged.
 */
export default function NextUsagePage() {
  usePageTitle("Usage");
  const [action, setAction] = useState<ReactNode>(null);
  const context = useMemo(() => ({ setActionButton: setAction }), []);
  const pageMap = usePermissionMap(requiredPagePermissionsMap);
  const prometheusDocs = getFrontendDocsUrl("admin/observability/metrics");
  const canReadModels = pageMap?.["/llm/models"] === true;
  return (
    <UsageLayoutContext.Provider value={context}>
      <div className="flex min-h-0 flex-1 flex-col">
        <PageBar
          title="Usage"
          actions={
            <>
              {action}
              {(canReadModels || prometheusDocs) && (
                <Menu>
                  <MenuTrigger asChild>
                    <Button variant="ghost" icon aria-label="More">
                      <MoreHorizontal />
                    </Button>
                  </MenuTrigger>
                  <MenuContent align="end">
                    {canReadModels && (
                      <MenuItem asChild icon={<Tag />}>
                        <Link href="/llm/models">Token prices</Link>
                      </MenuItem>
                    )}
                    {prometheusDocs && (
                      <MenuItem
                        asChild
                        icon={<BookOpen />}
                        description="The same numbers at scale"
                      >
                        <Link
                          href={prometheusDocs}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          Prometheus metrics
                        </Link>
                      </MenuItem>
                    )}
                  </MenuContent>
                </Menu>
              )}
            </>
          }
        />
        {/* The old page's band, its edges in line with the bar's. */}
        <div className="mx-auto w-full max-w-[1680px] min-w-0 px-4 py-4 sm:py-6">
          <CostExplorer />
        </div>
      </div>
    </UsageLayoutContext.Provider>
  );
}
