"use client";

import { ClientRedirect } from "@/components/client-redirect";
import { useSearchParams } from "@/lib/navigation";

export default function NewRolePage() {
  const searchParams = useSearchParams();
  const from = searchParams.get("from");
  const target = from
    ? `/settings/roles?create=1&from=${encodeURIComponent(from)}`
    : "/settings/roles?create=1";
  return <ClientRedirect to={target} />;
}
