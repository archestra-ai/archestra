"use client";

import { Layers, Plus } from "lucide-react";
import { Button } from "@/components/kit/button";
import { EmptyCard } from "@/components/kit/empty-card";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Skeleton } from "@/components/kit/skeleton";
import { Tooltip } from "@/components/kit/tooltip";
import { SmallTeamTierBanner } from "@/components/small-team-tier-banner";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import dynamic from "@/lib/dynamic";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useRouter } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { DebugRoleDialog } from "./_parts/debug-role-dialog";
import { ROLES_HREF } from "./_parts/links";

const RolesList = dynamic(
  () =>
    // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
    import("./_parts/roles-list.ee").then((m) => ({ default: m.RolesList })),
  { loading: () => <Skeleton className="h-64 w-full" /> },
);

/**
 * Roles: the custom roles an organization authored. Built-in roles are read
 * in a dialog; anyone allowed can open the app as someone else to check
 * what their roles let them do.
 */
export default function NextRolesPage() {
  usePageTitle("Roles");
  const router = useRouter();
  const enterprise = useEnterpriseFeature("core");
  const { data: canCreate } = useHasPermissions({ ac: ["create"] });
  const refusal = !enterprise
    ? "Custom roles need an Enterprise license"
    : canCreate === false
      ? "You don't have permission to create roles"
      : null;
  const createButton = (
    <Tooltip content={refusal}>
      <Button
        type="button"
        variant="primary"
        aria-disabled={refusal ? true : undefined}
        onClick={() => {
          if (!refusal) router.push(`${ROLES_HREF}/new`);
        }}
      >
        <Plus aria-hidden />
        Create role
      </Button>
    </Tooltip>
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title="Roles" actions={createButton} />
      <div className={cn(PAGE_COLUMN_CLASS, "space-y-3")}>
        <SmallTeamTierBanner featureName="RBAC" />
        {enterprise ? (
          <RolesList
            createButton={createButton}
            debugAction={<DebugRoleDialog />}
          />
        ) : (
          <EmptyCard
            icon={Layers}
            title="Custom roles need an Enterprise license"
            description="Activate an Enterprise license to author roles beyond the built-in ones."
            action={
              <Button asChild>
                <a href="mailto:sales@archestra.ai">Contact sales</a>
              </Button>
            }
          />
        )}
      </div>
    </div>
  );
}
