"use client";

import type { DreamerHandoff } from "@archestra/shared/dreamer";
import { Copy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/lib/clipboard";
import { DreamerCard } from "./dreamer-ui";
import { HANDOFF_OWNER_LABELS, handoffPrompt } from "./dreamer.utils";

/**
 * A handoff's brief in place of a diff: whom it is for, the problem, what to
 * do and when it is done (a brief made before handoffs had a done condition
 * shows none), with a button that copies it as a prompt for a coding agent.
 */
export function HandoffBrief({ handoff }: { handoff: DreamerHandoff }) {
  const copyPrompt = async () => {
    try {
      await copyToClipboard(handoffPrompt(handoff));
      toast.success("Prompt copied");
    } catch {
      toast.error("Couldn't copy the prompt");
    }
  };

  return (
    <DreamerCard className="flex flex-col gap-4 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <span className="text-xs text-muted-foreground">Handoff brief</span>
        <Button size="sm" variant="outline" onClick={copyPrompt}>
          <Copy className="size-4" />
          <span>Copy prompt for agent</span>
        </Button>
      </div>
      <BriefField label="For">{HANDOFF_OWNER_LABELS[handoff.owner]}</BriefField>
      <BriefField label="Problem">{handoff.problem}</BriefField>
      <BriefField label="Recommended action">
        {handoff.recommended_action}
      </BriefField>
      {handoff.done_condition && (
        <BriefField label="Done when">{handoff.done_condition}</BriefField>
      )}
    </DreamerCard>
  );
}

// === internal ===

function BriefField({ label, children }: { label: string; children: string }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <p className="whitespace-pre-wrap">{children}</p>
    </div>
  );
}
