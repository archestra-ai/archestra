"use client";
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.

import { DocsPage, getDocsUrl } from "@archestra/shared";
import { MoreHorizontal, Plus } from "lucide-react";
import { useState } from "react";
import { CopyButton } from "@/components/copy-button";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { ExternalDocsLink } from "@/components/external-docs-link";
import Link from "@/components/link";
import { QueryLoadError } from "@/components/query-load-error";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import {
  useAgentWebhookTriggers,
  useDeleteWebhookTrigger,
  useSetWebhookTriggerEnabled,
  type WebhookTrigger,
} from "@/lib/webhook-trigger.query";
import { WebhookTriggerDialog } from "./webhook-trigger-dialog";
import { schemeLabel } from "./webhook-trigger-form.utils";

/**
 * The agent's webhook triggers: signed URLs that start a run per event.
 * Shown only where the deployment turns the feature on.
 */
export function AgentWebhookTriggersSection({
  agentId,
  canEdit,
}: {
  agentId: string;
  /** Whether the reader may change the agent, which adding a trigger takes. */
  canEdit: boolean;
}) {
  const enabled = useFeature("webhookTriggersEnabled");
  const triggers = useAgentWebhookTriggers(enabled ? agentId : null);
  // undefined: closed; null: creating; a trigger: editing it.
  const [editing, setEditing] = useState<WebhookTrigger | null | undefined>();
  const [deleting, setDeleting] = useState<WebhookTrigger | null>(null);
  const deleteTrigger = useDeleteWebhookTrigger();
  if (!enabled) return null;
  const list = triggers.data ?? [];

  return (
    <section
      id="agent-webhook-triggers"
      className="@container overflow-hidden rounded-xl border bg-card"
      aria-label="Webhook triggers"
    >
      <div className="flex items-center justify-between gap-3 border-b bg-muted/40 px-5 py-3">
        <h2 className="text-sm font-semibold">
          Webhook triggers{" "}
          {triggers.data && (
            <span className="ml-1.5 font-normal text-muted-foreground">
              {list.length}
            </span>
          )}
        </h2>
        {canEdit && list.length > 0 && (
          <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
            <Plus className="size-4" />
            <span>Add webhook trigger</span>
          </Button>
        )}
      </div>
      <div className="px-5 py-3">
        {triggers.isPending ? (
          <Skeleton className="h-20 w-full" />
        ) : triggers.isLoadingError ? (
          <QueryLoadError
            title="Couldn’t load webhook triggers"
            error={triggers.error}
            onRetry={() => void triggers.refetch()}
            className="py-6"
          />
        ) : !list.length ? (
          <div className="space-y-2 py-4 text-center">
            <p className="text-sm font-medium">No webhook triggers yet</p>
            <p className="text-xs text-muted-foreground">
              Run this agent when another app sends a signed event.{" "}
              <ExternalDocsLink
                href={getDocsUrl(DocsPage.PlatformAgentTriggersWebhookTriggers)}
              >
                Learn more
              </ExternalDocsLink>
            </p>
            {canEdit && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setEditing(null)}
              >
                <Plus className="size-3.5" />
                <span>Add webhook trigger</span>
              </Button>
            )}
          </div>
        ) : (
          <ul className="divide-y">
            {list.map((trigger) => (
              <WebhookTriggerRow
                key={trigger.id}
                trigger={trigger}
                canEdit={canEdit}
                onEdit={() => setEditing(trigger)}
                onDelete={() => setDeleting(trigger)}
              />
            ))}
          </ul>
        )}
      </div>
      {editing !== undefined && (
        <WebhookTriggerDialog
          key={editing?.id ?? "new"}
          agentId={agentId}
          trigger={editing}
          open
          onOpenChange={(open) => {
            if (!open) setEditing(undefined);
          }}
        />
      )}
      <DeleteConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title="Delete webhook trigger?"
        description={
          <span>
            “{deleting?.name}” stops accepting events, and its signing secret is
            discarded.
          </span>
        }
        isPending={deleteTrigger.isPending}
        onConfirm={async () => {
          if (!deleting) return;
          await deleteTrigger.mutateAsync(deleting.id);
          setDeleting(null);
        }}
      />
    </section>
  );
}

function WebhookTriggerRow({
  trigger,
  canEdit,
  onEdit,
  onDelete,
}: {
  trigger: WebhookTrigger;
  canEdit: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const setEnabled = useSetWebhookTriggerEnabled();
  // Deliveries are audited as the trigger's service account, which only an
  // audit admin sees in the logs.
  const { data: canSeeDeliveries } = useHasPermissions({ auditLog: ["admin"] });
  const status = !trigger.hasSecret
    ? "No secret"
    : trigger.enabled
      ? "Active"
      : "Disabled";
  return (
    <li className="flex min-w-0 items-start gap-3 py-2 first:pt-0 last:pb-0">
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium leading-5">
            {trigger.name}
          </span>
          <Badge variant={status === "Active" ? "secondary" : "outline"}>
            {status}
          </Badge>
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs leading-4 text-muted-foreground">
          <span className="shrink-0">
            {schemeLabel(trigger.signatureScheme)}
          </span>
          <span aria-hidden>·</span>
          <code className="truncate">{trigger.url}</code>
          <CopyButton text={trigger.url} />
        </div>
      </div>
      {(canSeeDeliveries || canEdit) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={`Actions for ${trigger.name}`}
            >
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {canSeeDeliveries && (
              <DropdownMenuItem asChild>
                <Link href={deliveriesLogHref(trigger.name)}>View in logs</Link>
              </DropdownMenuItem>
            )}
            {canEdit && (
              <>
                <DropdownMenuItem onSelect={onEdit}>Edit</DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!trigger.hasSecret || setEnabled.isPending}
                  onSelect={() =>
                    setEnabled.mutate({
                      id: trigger.id,
                      enabled: !trigger.enabled,
                    })
                  }
                >
                  {trigger.enabled ? "Disable" : "Enable"}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={onDelete}>
                  Delete
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </li>
  );
}

/** The audit log, narrowed to this trigger: its deliveries and its changes. */
function deliveriesLogHref(triggerName: string): string {
  const params = new URLSearchParams({
    type: "audit",
    resourceType: "webhookTrigger",
    resourceName: triggerName,
  });
  return `/logs?${params.toString()}`;
}
