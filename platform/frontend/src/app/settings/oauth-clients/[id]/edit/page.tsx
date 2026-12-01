"use client";

import { ClientRedirect } from "@/components/client-redirect";
import { useParams, useSearchParams } from "@/lib/navigation";

export default function EditOauthClientPage() {
  const { id } = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const fromList = searchParams.get("from") === "list";
  const target = fromList
    ? `/settings/oauth-clients?edit=${encodeURIComponent(id)}`
    : `/settings/oauth-clients/${encodeURIComponent(id)}?edit=1`;
  return <ClientRedirect to={target} />;
}
