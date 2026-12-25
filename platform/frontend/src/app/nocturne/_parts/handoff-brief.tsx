"use client";

import type { NocturneHandoff } from "@archestra/shared/nocturne";
import { Copy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/lib/clipboard";
import { NocturneCard } from "./nocturne-ui";
import { HANDOFF_OWNER_LABELS, handoffPrompt } from "./nocturne.utils";

/**
 * A handoff's brief in place of a diff: whom it is for, the problem, what to
 * do and when it is done (a brief made before handoffs had a done condition
 * shows none), with a button that copies it as a prompt for a coding agent.
 */
export function HandoffBrief({ handoff }: { handoff: NocturneHandoff }) {
  const copyPrompt = async () => {
    try {
      await copyToClipboard(handoffPrompt(handoff));
      toast.success("Prompt copied");
    } catch {
      toast.error("Couldn't copy the prompt");
    }
  };

  return (
    <NocturneCard className="flex flex-col gap-4 p-4">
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
      {handoff.policy && <PolicyDraft policy={handoff.policy} />}
    </NocturneCard>
  );
}

// === internal ===

/** The guardrails rules a handoff proposes, and the calls they were tried on. */
function PolicyDraft({
  policy,
}: {
  policy: NonNullable<NocturneHandoff["policy"]>;
}) {
  return (
    <>
      {policy.repository && (
        <BriefField label="Policy repository">{policy.repository}</BriefField>
      )}
      <CodeField label="Rules to add">{policy.rules}</CodeField>
      <CodeField label="Calls these rules stop">{policy.risk}</CodeField>
      <CodeField label="Calls that still go through">
        {policy.allowed}
      </CodeField>
    </>
  );
}

function CodeField({ label, children }: { label: string; children: string }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs">
        {children.trim()}
      </pre>
    </div>
  );
}

function BriefField({ label, children }: { label: string; children: string }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <p className="whitespace-pre-wrap">{children}</p>
    </div>
  );
}
