"use client";

import { useEffect } from "react";
import { useRouter } from "@/lib/navigation";
import { useTriggerStatuses } from "./_parts/use-trigger-statuses";

export default function MessagingChannelSettingsPage() {
  const router = useRouter();
  const { isLoading, firstProviderHref } = useTriggerStatuses();

  useEffect(() => {
    if (isLoading || !firstProviderHref) return;
    router.replace(firstProviderHref);
  }, [firstProviderHref, isLoading, router]);

  return null;
}
