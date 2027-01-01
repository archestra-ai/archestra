"use client";

import { useEffect } from "react";
import { useParams, useRouter, useSearchParams } from "@/lib/navigation";
import { serverHref } from "../../_parts/registry-links";

/**
 * /next: a server is edited on its own page, under Settings. Old edit links
 * land there. The connection test (`?step=test`, where adding a server ends)
 * opens the page from its top, which offers Install.
 */
export default function NextMcpServerEditRedirect() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const toTest = useSearchParams().get("step") === "test";
  useEffect(() => {
    router.replace(`${serverHref(id)}${toTest ? "" : "#settings"}`);
  }, [id, router, toTest]);
  return null;
}
