"use client";

import { ClientRedirect } from "@/components/client-redirect";
import { useParams } from "@/lib/navigation";
import { roleHref } from "../../_parts/links";

/** Roles are edited on their own page; old edit links land there. */
export default function EditRoleRedirect() {
  const { id } = useParams<{ id: string }>();
  return <ClientRedirect to={roleHref(id)} />;
}
