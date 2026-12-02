"use client";

import { ClientRedirect } from "@/components/client-redirect";
import { useParams } from "@/lib/navigation";

export default function EditServiceAccountPage() {
  const { id } = useParams<{ id: string }>();
  return <ClientRedirect to={`/settings/service-accounts/${id}?edit=1`} />;
}
