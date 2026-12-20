"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { useState } from "react";
import { toast } from "sonner";
import { AGENT_PAGE_CONFIGS } from "@/components/agent-pages/agent-page-config";
import { AgentVersionHistoryDialog } from "@/components/agent-version-history-dialog";
import { CloneAgentDialog } from "@/components/clone-agent-dialog";
import { ConfirmDialog } from "@/components/kit/dialog";
import {
  useDeleteProfile,
  useExportAgent,
  usePermanentlyDeleteProfile,
} from "@/lib/agent.query";
import { useRouter } from "@/lib/navigation";
import { agentHref } from "./agent-links";

type CloneSource = Pick<
  archestraApiTypes.GetAgentResponses["200"],
  "id" | "name" | "agentType" | "scope" | "teams"
>;

/**
 * The actions an agent's menus open, with their dialogs: Clone, Version
 * history, Delete, Delete permanently and Export. The list and the agent's
 * page share them, so they ask and say the same things in both places.
 */
export function useAgentActionDialogs({
  onDeleted,
}: {
  /** After a soft delete succeeds (the page leaves for the list). */
  onDeleted?: () => void;
} = {}) {
  const router = useRouter();
  const [cloning, setCloning] = useState<CloneSource | null>(null);
  const [history, setHistory] = useState<{
    id: string;
    canModify: boolean;
  } | null>(null);
  const [deleting, setDeleting] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [purging, setPurging] = useState<{ id: string; name: string } | null>(
    null,
  );
  const deleteAgent = useDeleteProfile();
  const purgeAgent = usePermanentlyDeleteProfile();
  const exportMutation = useExportAgent();

  const exportAgent = (agent: { id: string; name: string }) => {
    exportMutation.mutate(agent.id, {
      onSuccess: (data) => {
        if (!data) return;
        const blob = new Blob([JSON.stringify(data, null, 2)], {
          type: "application/json",
        });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `${agent.name.replace(/\s+/g, "-").toLowerCase()}-agent.json`;
        link.click();
        URL.revokeObjectURL(url);
      },
    });
  };

  const dialogs = (
    <>
      <CloneAgentDialog
        agent={cloning}
        onOpenChange={(open) => {
          if (!open) setCloning(null);
        }}
        // The copy opens on its own page, where its name is edited in place.
        onCloned={(cloned) => router.push(agentHref(cloned.id))}
      />
      <AgentVersionHistoryDialog
        agentId={history?.id ?? null}
        canModify={!!history?.canModify}
        onOpenChange={(open) => {
          if (!open) setHistory(null);
        }}
      />
      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title={`Delete ${deleting?.name ?? "agent"}?`}
        description="It moves to Deleted, where it can be restored."
        confirmLabel="Delete agent"
        pendingLabel="Deleting…"
        isPending={deleteAgent.isPending}
        onConfirm={() => {
          if (!deleting) return;
          deleteAgent.mutate(deleting.id, {
            onSuccess: (result) => {
              if (!result) return;
              toast.success("Agent deleted");
              setDeleting(null);
              onDeleted?.();
            },
          });
        }}
      />
      <ConfirmDialog
        open={!!purging}
        onOpenChange={(open) => {
          if (!open) setPurging(null);
        }}
        title={`Delete ${purging?.name ?? "agent"} permanently?`}
        description={
          purging
            ? AGENT_PAGE_CONFIGS.agent.permanentDeleteDescription(purging.name)
            : undefined
        }
        confirmLabel="Delete permanently"
        pendingLabel="Deleting…"
        isPending={purgeAgent.isPending}
        onConfirm={() => {
          if (!purging) return;
          purgeAgent.mutate(purging.id, {
            onSuccess: (ok) => {
              if (ok) setPurging(null);
            },
          });
        }}
      />
    </>
  );

  return {
    requestClone: setCloning,
    requestHistory: (id: string, canModify: boolean) =>
      setHistory({ id, canModify }),
    requestDelete: (agent: { id: string; name: string }) => setDeleting(agent),
    requestPermanentDelete: (agent: { id: string; name: string }) =>
      setPurging(agent),
    exportAgent,
    exporting: exportMutation.isPending,
    dialogs,
  };
}
