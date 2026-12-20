"use client";

import { Boxes } from "lucide-react";
import { ENVIRONMENT_DEFAULT_VALUE } from "@/app/mcp/registry/_parts/environment-edit-link";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { useEnvironments } from "@/lib/environment.query";
import { useParams } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import { EnvironmentPage } from "../_parts/environment-page";
import { ENVIRONMENTS_HREF } from "../_parts/links";

/**
 * /next: one page to read and edit an environment. `default` is the
 * organization's Default environment.
 */
export default function EnvironmentDetailPage() {
  const { id } = useParams<{ id: string }>();
  const query = useEnvironments();
  const organization = useOrganization();
  const isDefault = id === ENVIRONMENT_DEFAULT_VALUE;
  if (
    (query.isPending && query.fetchStatus !== "idle") ||
    (isDefault && organization.isPending)
  )
    return null;
  const environment = query.data?.environments.find((each) => each.id === id);
  if (isDefault && organization.data)
    return (
      <EnvironmentPage
        defaultAssignedCount={query.data?.defaultAssignedCatalogCount ?? 0}
      />
    );
  if (environment)
    return <EnvironmentPage key={environment.id} environment={environment} />;
  const error = query.isError ? query.error : organization.error;
  return (
    <>
      <PageBar back={{ label: "Environments", href: ENVIRONMENTS_HREF }} />
      <div className={PAGE_COLUMN_CLASS}>
        {error ? (
          <LoadError
            title="Couldn't load this environment"
            error={error}
            onRetry={() => {
              void query.refetch();
              void organization.refetch();
            }}
          />
        ) : (
          <EmptyCard
            icon={Boxes}
            title="This environment no longer exists"
            description="It was deleted, or the link is wrong."
          />
        )}
      </div>
    </>
  );
}
