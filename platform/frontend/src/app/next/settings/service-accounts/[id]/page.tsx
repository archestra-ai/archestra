"use client";

import { Bot } from "lucide-react";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { useParams } from "@/lib/navigation";
import { useServiceAccount } from "@/lib/service-account.query";
import { SERVICE_ACCOUNTS_HREF } from "../_parts/links";
import { ServiceAccountPage } from "../_parts/service-account-page";

/** /next: one page to read and edit a service account. */
export default function ServiceAccountDetailPage() {
  const { id } = useParams<{ id: string }>();
  const query = useServiceAccount(id);
  if (query.isPending && query.fetchStatus !== "idle") return null;
  if (query.data)
    return <ServiceAccountPage key={query.data.id} account={query.data} />;
  return (
    <>
      <PageBar
        back={{ label: "Service accounts", href: SERVICE_ACCOUNTS_HREF }}
      />
      <div className={PAGE_COLUMN_CLASS}>
        {query.isError ? (
          <LoadError
            title="Couldn't load this service account"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : (
          <EmptyCard
            icon={Bot}
            title="This service account no longer exists"
            description="It was deleted, or the link is wrong."
          />
        )}
      </div>
    </>
  );
}
