"use client";

import { useEffect } from "react";
import { useParams, useRouter, useSearchParams } from "@/lib/navigation";

/**
 * The old edit address: a plugin is edited on its own page, so this
 * forwards there with the same query, less the old form's `step`.
 */
export default function NextPluginEditRedirect() {
  const { id } = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const router = useRouter();
  useEffect(() => {
    const params = new URLSearchParams(searchParams.toString());
    params.delete("step");
    const query = params.toString();
    router.replace(`/next/plugins/${id}${query ? `?${query}` : ""}`);
  }, [id, router, searchParams]);
  return null;
}
