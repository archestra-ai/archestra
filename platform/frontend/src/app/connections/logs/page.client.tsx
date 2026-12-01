"use client";

import { useEffect } from "react";
import { ErrorBoundary } from "@/app/_parts/error-boundary";
import { useLogsHeaderAction } from "@/app/_parts/logs-section-layout";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { ConnectionLogTable } from "./_parts/connection-log-table";
import { useConnectionsWindow } from "./_parts/use-connections-window";

/** Views that lived on this page before Usage covered them. */
const USAGE_VIEWS = new Set(["usage", "users", "user", "agent", "service"]);

export default function ConnectionLogsPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { window, timeRangePicker } = useConnectionsWindow();
  // Every log page keeps its time range in the header's top-right corner.
  useLogsHeaderAction(timeRangePicker);

  // Earlier links to a usage or coverage view open Usage.
  const view = searchParams.get("view");
  const movedTo =
    view !== null && USAGE_VIEWS.has(view)
      ? "/usage?metric=requests&group=client"
      : null;
  useEffect(() => {
    if (movedTo) router.replace(movedTo);
  }, [movedTo, router]);
  if (movedTo) return null;

  return (
    <ErrorBoundary>
      <ConnectionLogTable window={window} />
    </ErrorBoundary>
  );
}
