"use client";

import { ClientRedirect } from "@/components/client-redirect";
import { useParams } from "@/lib/navigation";
import { serviceAccountHref } from "../../_parts/links";

/** The account's page is its edit page: old Edit links land there. */
export default function EditServiceAccountRedirect() {
  const { id } = useParams<{ id: string }>();
  return <ClientRedirect to={serviceAccountHref(id)} />;
}
