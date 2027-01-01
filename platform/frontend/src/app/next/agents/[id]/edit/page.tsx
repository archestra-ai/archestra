"use client";

import { useEffect } from "react";
import { useParams, useRouter, useSearchParams } from "@/lib/navigation";
import { agentEditRedirectHref } from "../../_parts/agent-links";

/** /next: an agent is edited on its own page; old edit links land there. */
export default function NextAgentEditRedirect() {
  const { id } = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const router = useRouter();
  useEffect(() => {
    router.replace(
      agentEditRedirectHref(id, new URLSearchParams(searchParams.toString())),
    );
  }, [id, searchParams, router]);
  return null;
}
