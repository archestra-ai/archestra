"use client";
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.

import { FormDialog } from "@/components/form-dialog";
import { QueryLoadError } from "@/components/query-load-error";
import { Badge } from "@/components/ui/badge";
import { DialogBody } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import {
  useWebhookTriggerDeliveries,
  type WebhookTrigger,
  type WebhookTriggerDelivery,
} from "@/lib/webhook-trigger.query";

const STATUS_LABELS: Record<WebhookTriggerDelivery["status"], string> = {
  queued: "Queued",
  dispatching: "Starting",
  started: "Started",
  completed: "Completed",
  uncertain: "Unknown",
  ignored_cooldown: "Cooldown",
  failed: "Failed",
};

export function WebhookTriggerDeliveriesDialog({
  trigger,
  onOpenChange,
}: {
  trigger: WebhookTrigger | null;
  onOpenChange: (open: boolean) => void;
}) {
  const deliveries = useWebhookTriggerDeliveries(trigger?.id ?? null);
  return (
    <FormDialog
      open={trigger !== null}
      onOpenChange={onOpenChange}
      title="Recent deliveries"
      description={trigger?.name}
      size="medium"
    >
      <DialogBody>
        {deliveries.isPending ? (
          <Skeleton className="h-24 w-full" />
        ) : deliveries.isLoadingError ? (
          <QueryLoadError
            title="Couldn’t load deliveries"
            error={deliveries.error}
            onRetry={() => void deliveries.refetch()}
            className="py-6"
          />
        ) : !deliveries.data.length ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            No events received yet.
          </p>
        ) : (
          <ul className="divide-y">
            {deliveries.data.map((delivery) => (
              <li key={delivery.id} className="space-y-1 py-2.5">
                <div className="flex items-center gap-2 text-sm">
                  <Badge
                    variant={
                      delivery.status === "failed" ? "destructive" : "secondary"
                    }
                  >
                    {STATUS_LABELS[delivery.status]}
                  </Badge>
                  <time
                    className="text-muted-foreground"
                    dateTime={new Date(delivery.createdAt).toISOString()}
                  >
                    {formatRelativeTimeFromNow(delivery.createdAt)}
                  </time>
                </div>
                <code className="block truncate text-xs text-muted-foreground">
                  {JSON.stringify(delivery.reference)}
                </code>
                {delivery.error && (
                  <p className="text-xs text-destructive">{delivery.error}</p>
                )}
              </li>
            ))}
          </ul>
        )}
      </DialogBody>
    </FormDialog>
  );
}
