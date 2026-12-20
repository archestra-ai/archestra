"use client";

import { HardDrive } from "lucide-react";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { useBlobProviders } from "@/lib/blob-provider.query";
import { useParams } from "@/lib/navigation";
import { BLOB_PROVIDERS_HREF } from "../_parts/blob-provider-facts";
import { BlobProviderPage } from "../_parts/blob-provider-page";

/** /next: one page to read and edit a blob provider. */
export default function BlobProviderDetailPage() {
  const { id } = useParams<{ id: string }>();
  const query = useBlobProviders();
  if (query.isPending && query.fetchStatus !== "idle") return null;
  const provider = query.data?.find((entry) => entry.id === id);
  if (provider)
    return (
      <BlobProviderPage
        key={provider.id}
        provider={provider}
        providers={query.data ?? []}
      />
    );
  return (
    <>
      <PageBar back={{ label: "Blob providers", href: BLOB_PROVIDERS_HREF }} />
      <div className={PAGE_COLUMN_CLASS}>
        {query.isError ? (
          <LoadError
            title="Couldn't load this blob provider"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : (
          <EmptyCard
            icon={HardDrive}
            title="This blob provider no longer exists"
            description="It was deleted, or the link is wrong."
          />
        )}
      </div>
    </>
  );
}
