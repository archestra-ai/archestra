"use client";

import { VirtualKeyPage } from "@/app/v2/llm/proxy/virtual-keys/_parts/virtual-key-page";
import { EmptyState } from "@/components/empty-state";
import { QueryLoadError } from "@/components/query-load-error";
import { useParams } from "@/lib/navigation";
import { useVirtualKey } from "@/lib/virtual-api-keys.query";

/** v2: one page to read and edit a virtual key. */
export default function VirtualKeyDetailPage() {
  const { id } = useParams<{ id: string }>();
  const query = useVirtualKey(id);
  if (query.isLoading) return null;
  if (query.isError) {
    return (
      <QueryLoadError
        title="Could not load this key"
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  if (!query.data) {
    return <EmptyState title="This key no longer exists" />;
  }
  return (
    <VirtualKeyPage
      key={query.data.id}
      keyType={query.data.keyType}
      virtualKey={query.data}
    />
  );
}
