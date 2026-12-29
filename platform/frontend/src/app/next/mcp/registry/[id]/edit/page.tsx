"use client";

import { useEffect } from "react";
import { useParams, useRouter } from "@/lib/navigation";
import { serverHref } from "../../_parts/registry-links";

/**
 * /next: a server is edited on its own page, under Settings. Old edit links
 * (any `?step=`) land there.
 */
export default function NextMcpServerEditRedirect() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  useEffect(() => {
    router.replace(`${serverHref(id)}#settings`);
  }, [id, router]);
  return null;
}
