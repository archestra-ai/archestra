"use client";

import { useEffect } from "react";
import { useRouter } from "@/lib/navigation";

/**
 * A page that only forwards to another: replaces the current history entry
 * with `to` once mounted, and renders nothing.
 */
export function ClientRedirect({
  to,
  keepQuery = false,
}: {
  to: string;
  /** Carry the current query string and hash over to `to`. */
  keepQuery?: boolean;
}) {
  const router = useRouter();

  useEffect(() => {
    router.replace(
      keepQuery ? `${to}${window.location.search}${window.location.hash}` : to,
    );
  }, [router, to, keepQuery]);

  return null;
}
