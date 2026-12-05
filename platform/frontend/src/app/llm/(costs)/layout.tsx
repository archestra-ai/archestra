"use client";

import { DocsPage, getDocsUrl } from "@archestra/shared";
import { requiredPagePermissionsMap } from "@archestra/shared/access-control";
import { createContext, useContext, useMemo, useState } from "react";
import { ExternalDocsLink } from "@/components/external-docs-link";
import { PageLayout } from "@/components/page-layout";
import { usePermissionMap } from "@/lib/auth/auth.query";
import { useTeamLimitAccess } from "@/lib/limits-access";
import { usePathname } from "@/lib/navigation";

// Cost Management sets limits and exports cost data. Looking back at what was
// spent is under Usage (`app/usage`).
const TABS = [
  { label: "Limits", href: "/llm/limits" },
  { label: "FinOps Export", href: "/llm/cost-exports" },
];

const PAGE_CONFIG: Record<
  string,
  { title: React.ReactNode; description: React.ReactNode }
> = {
  "/llm/limits": {
    title: "Limits",
    description: "Set spend and rate limits for LLM traffic.",
  },
  "/llm/cost-exports": {
    title: "FinOps Export",
    description: <CostExportsDescription />,
  },
};

function CostExportsDescription() {
  return (
    <>
      Export LLM cost and usage data.{" "}
      <ExternalDocsLink
        href={getDocsUrl(
          DocsPage.PlatformCostExports,
          "schedule-exports-to-object-storage",
        )}
        className="hover:underline"
      >
        Learn more
      </ExternalDocsLink>
    </>
  );
}

type CostsLayoutContextType = {
  setActionButton: (button: React.ReactNode) => void;
};

const CostsLayoutContext = createContext<CostsLayoutContextType>({
  setActionButton: () => {},
});

export function useSetCostsAction() {
  return useContext(CostsLayoutContext).setActionButton;
}

export default function CostsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const [actionButton, setActionButton] = useState<React.ReactNode>(null);
  const pageMap = usePermissionMap(requiredPagePermissionsMap);
  const limitsAccess = useTeamLimitAccess();
  const permissionMap: Record<string, boolean> | null = pageMap
    ? {
        ...pageMap,
        "/llm/limits": pageMap["/llm/limits"] || limitsAccess.canRead,
      }
    : null;

  // Wait for the permission answer rather than flashing tabs that would only
  // render a forbidden page.
  const tabs = TABS.filter(({ href }) => permissionMap?.[href] === true);

  const config = PAGE_CONFIG[pathname] ?? {
    title: "Cost Management",
    description: "Set spend and rate limits, and export cost data.",
  };

  const contextValue = useMemo(() => ({ setActionButton }), []);

  return (
    <CostsLayoutContext.Provider value={contextValue}>
      <PageLayout
        minWidth="phone"
        title={config.title}
        description={config.description}
        tabs={tabs.length > 1 ? tabs : []}
        actionButton={actionButton}
      >
        {children}
      </PageLayout>
    </CostsLayoutContext.Provider>
  );
}
