"use client";

import { KeyRound } from "lucide-react";
import { useEffect } from "react";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS } from "@/components/kit/page-header";
import { useLlmProviderApiKey } from "@/lib/llm-provider-api-keys.query";
import { useParams, useRouter } from "@/lib/navigation";
import { ApiKeyPage } from "../_parts/api-key-page";

/**
 * /next: one page to read and edit a provider key. A GitHub Copilot plan is
 * managed in the wizard that connected it, on the list page.
 */
export default function ProviderKeyDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const query = useLlmProviderApiKey(id);
  const plan = query.data?.isGithubAppKey === true;
  useEffect(() => {
    if (plan) router.replace(`/next/llm/model-providers?edit=${id}`);
  }, [plan, id, router]);
  if (query.isLoading || plan) return null;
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
  return <ApiKeyPage key={query.data.id} apiKey={query.data} />;
}
