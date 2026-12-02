"use client";

import { ClientRedirect } from "@/components/client-redirect";
import { useParams, useSearchParams } from "@/lib/navigation";

export default function EditRolePage() {
  const { id } = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const fromList = searchParams.get("from") === "list";
  const target = fromList
    ? `/settings/roles?edit=${encodeURIComponent(id)}`
    : `/settings/roles/${encodeURIComponent(id)}?edit=1`;
  return <ClientRedirect to={target} />;
}
