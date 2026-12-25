"use client";

import { requiredPagePermissionsMap } from "@archestra/shared/access-control";
import { createContext, useContext, useMemo, useState } from "react";
import { ExternalDocsLink } from "@/components/external-docs-link";
import Link from "@/components/link";
import { PageLayout } from "@/components/page-layout";
import { usePermissionMap } from "@/lib/auth/auth.query";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import { useTeamLimitAccess } from "@/lib/limits-access";

// Usage looks back: what models cost, and how much agents and external
// clients are used. Setting limits and exporting are under Cost Management
// (`app/llm/(costs)`).

/**
 * The Usage description for a team admin without organization cost
 * access. Team admins may not be able to open Model Settings, so the link is
 * shown only to those who can.
 */
function TeamSpendDescription({ canReadModels }: { canReadModels: boolean }) {
  return (
    <>
      Track spend, token usage and requests across the teams you administer.
      {canReadModels && (
        <>
          {" "}
          <ModelSettingsNote />
        </>
      )}
    </>
  );
}

function ModelSettingsNote() {
  return (
    <>
      Token prices are set in{" "}
      <Link href="/llm/models" className="text-primary hover:underline">
        Model Settings
      </Link>
      .
    </>
  );
}

/** Points at the Prometheus metrics that cover the same ground at scale. */
function PrometheusNote({ href }: { href: string | null }) {
  if (!href) return null;
  return (
    <>
      {" "}
      For the same numbers at scale, see{" "}
      <ExternalDocsLink
        href={href}
        className="hover:underline"
        showIcon={false}
      >
        Prometheus metrics
      </ExternalDocsLink>
      .
    </>
  );
}

type UsageLayoutContextType = {
  setActionButton: (button: React.ReactNode) => void;
};

/** Where Usage's body puts its header control; `/next/usage` provides it too. */
export const UsageLayoutContext = createContext<UsageLayoutContextType>({
  setActionButton: () => {},
});

/** Puts a control, such as the time range, in the Usage header. */
export function useSetUsageAction() {
  return useContext(UsageLayoutContext).setActionButton;
}

export default function UsageLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const [actionButton, setActionButton] = useState<React.ReactNode>(null);
  const pageMap = usePermissionMap(requiredPagePermissionsMap);
  const limitsAccess = useTeamLimitAccess();
  const teamScoped = pageMap?.["/usage"] === false && limitsAccess.isTeamAdmin;

  const contextValue = useMemo(() => ({ setActionButton }), []);

  return (
    <UsageLayoutContext.Provider value={contextValue}>
      <PageLayout
        minWidth="phone"
        title="Usage"
        description={
          <>
            {teamScoped ? (
              <TeamSpendDescription
                canReadModels={pageMap?.["/llm/models"] === true}
              />
            ) : (
              <>
                See what your organization spends on models, and how its agents,
                tools and external clients are used. <ModelSettingsNote />
              </>
            )}
            <PrometheusNote
              href={getFrontendDocsUrl("admin/observability/metrics")}
            />
          </>
        }
        actionButton={actionButton}
      >
        {children}
      </PageLayout>
    </UsageLayoutContext.Provider>
  );
}
