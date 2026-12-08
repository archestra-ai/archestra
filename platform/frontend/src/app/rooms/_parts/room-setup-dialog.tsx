"use client";

import { CopyableCode } from "@/components/copyable-code";
import { StandardDialog } from "@/components/standard-dialog";

/**
 * Shown after "Set up once" on a room card: the prompt a person pastes into
 * their coding agent. Open while there is a prompt.
 */
export function RoomSetupDialog({
  prompt,
  copied,
  onClose,
}: {
  prompt: string | null;
  /** Whether the prompt is already on the clipboard. */
  copied: boolean;
  onClose: () => void;
}) {
  return (
    <StandardDialog
      open={prompt !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Set up your coding agent"
      description={
        copied
          ? "The prompt is copied. Paste it into your coding agent (Claude Code or Codex)."
          : "Copy the prompt and paste it into your coding agent (Claude Code or Codex)."
      }
      bodyClassName="space-y-3"
    >
      {prompt !== null ? (
        <CopyableCode
          value={prompt}
          toastMessage="Setup prompt copied"
          className="items-start"
        >
          <pre className="font-mono text-xs break-words whitespace-pre-wrap">
            {prompt}
          </pre>
        </CopyableCode>
      ) : null}
      <p className="text-sm text-muted-foreground">
        You do this once per machine. After that, a session joins a room with
        the join command.
      </p>
    </StandardDialog>
  );
}
