"use client";

import { useEffect } from "react";
import { PAGE_COLUMN_CLASS } from "@/components/kit/page-header";
import { Skeleton } from "@/components/kit/skeleton";
import { useParams, useRouter, useSearchParams } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { gatewayEditRedirectHref } from "../../_parts/gateway-links";

/** /next: a gateway is edited on its own page; old edit links land there. */
export default function NextGatewayEditRedirect() {
  const { id } = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const router = useRouter();
  useEffect(() => {
    router.replace(
      gatewayEditRedirectHref(id, new URLSearchParams(searchParams.toString())),
    );
  }, [id, searchParams, router]);
  return (
    <div className={cn(PAGE_COLUMN_CLASS, "pt-8")} aria-busy>
      <Skeleton className="h-10 w-1/2" />
    </div>
  );
}
