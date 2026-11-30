"use client";

import { useEffect } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { useParams, useRouter, useSearchParams } from "@/lib/navigation";

/**
 * `/settings/identity-providers/[id]/edit` — redirects to the provider's own
 * combined details/edit page (`/settings/identity-providers/[id]`), keeping any
 * query parameters (such as `?section=role-mapping`).
 */
export default function IdentityProviderEditRedirectPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const query = searchParams.toString();
  const href = `/settings/identity-providers/${encodeURIComponent(id)}${query ? `?${query}` : ""}`;

  useEffect(() => {
    router.replace(href);
  }, [href, router]);

  return <Skeleton className="h-96 w-full rounded-xl" />;
}
