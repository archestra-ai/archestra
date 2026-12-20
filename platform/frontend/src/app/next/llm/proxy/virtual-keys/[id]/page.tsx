"use client";

import { KeyRound } from "lucide-react";
import { VirtualKeyPage } from "@/app/next/llm/proxy/virtual-keys/_parts/virtual-key-page";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS } from "@/components/kit/page-header";
import { useParams } from "@/lib/navigation";
import { useVirtualKey } from "@/lib/virtual-api-keys.query";

/** /next: one page to read and edit a virtual key. */
export default function VirtualKeyDetailPage() {
  const { id } = useParams<{ id: string }>();
  const query = useVirtualKey(id);
  if (query.isLoading) return null;
  if (query.isError) {
    return (
      <div className={PAGE_COLUMN_CLASS}>
        <LoadError
          title="Could not load this key"
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </div>
    );
  }
  if (!query.data) {
    return (
      <div className={PAGE_COLUMN_CLASS}>
        <EmptyCard
          icon={KeyRound}
          title="This key no longer exists"
          description="It was deleted, or the link is wrong."
        />
      </div>
    );
  }
  return (
    <VirtualKeyPage
      key={query.data.id}
      keyType={query.data.keyType}
      virtualKey={query.data}
    />
  );
}
