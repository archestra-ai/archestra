"use client";

import { Layers } from "lucide-react";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Skeleton } from "@/components/kit/skeleton";
import dynamic from "@/lib/dynamic";
import { useParams } from "@/lib/navigation";
import { useRole } from "@/lib/role.query";
import { ROLES_HREF } from "../_parts/links";

const RolePage = dynamic(
  () =>
    // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
    import("../_parts/role-page.ee").then((m) => ({ default: m.RolePage })),
  { loading: () => <Skeleton className="h-64 w-full" /> },
);

/** /next: one page to read and edit a role. */
export default function RoleDetailPage() {
  const { id } = useParams<{ id: string }>();
  const query = useRole(id);
  if (query.isPending && query.fetchStatus !== "idle") return null;
  if (query.data) return <RolePage key={query.data.id} role={query.data} />;
  return (
    <>
      <PageBar back={{ label: "Roles", href: ROLES_HREF }} />
      <div className={PAGE_COLUMN_CLASS}>
        {query.isError ? (
          <LoadError
            title="Couldn't load this role"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : (
          <EmptyCard
            icon={Layers}
            title="This role no longer exists"
            description="It was deleted, or the link is wrong."
          />
        )}
      </div>
    </>
  );
}
