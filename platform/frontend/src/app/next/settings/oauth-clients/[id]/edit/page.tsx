"use client";

import { ClientRedirect } from "@/components/client-redirect";
import { useParams } from "@/lib/navigation";
import { oauthClientHref } from "../../_parts/links";

/** The client's page is its edit page: old Edit links land there. */
export default function EditOauthClientRedirect() {
  const { id } = useParams<{ id: string }>();
  return <ClientRedirect to={oauthClientHref(id)} />;
}
