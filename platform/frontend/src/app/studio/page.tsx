"use client";

import { useEffect } from "react";
import { useRouter } from "@/lib/navigation";

// The Studio Overview exists only under /next; with the old pages kept, the
// Studio row opens Agents, as it did before the Overview.
export default function StudioIndexPage() {
  const router = useRouter();
  useEffect(() => {
    router.replace("/agents");
  }, [router]);
  return null;
}
