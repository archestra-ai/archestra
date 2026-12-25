"use client";

import { Copy, Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { StandardDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { copyToClipboard } from "@/lib/clipboard";
import { useAppName } from "@/lib/hooks/use-app-name";
import type { Room } from "./rooms.query";
import { roomSeatPrompts } from "./rooms.utils";

/**
 * The prompts that seat sessions in a room by hand: one session, a project,
 * or the whole machine. The person copies one and pastes it into their
 * coding agent.
 */
export function RoomSeatDialog({
  room,
  open,
  onOpenChange,
}: {
  room: Room;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const appName = useAppName();
  const [shown, setShown] = useState<string | null>(null);
  const prompts = roomSeatPrompts({ appName, roomName: room.name });

  return (
    <StandardDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setShown(null);
        onOpenChange(next);
      }}
      title={`Seat a session in "${room.name}"`}
      description="Copy a prompt and paste it into your coding agent (Claude Code or Codex)."
      bodyClassName="space-y-2"
    >
      {prompts.map(({ id, label, prompt }) => (
        <div key={id} className="rounded-lg border p-3">
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1 text-sm font-medium">{label}</div>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={shown === id ? "Hide prompt" : "See prompt"}
                  aria-expanded={shown === id}
                  onClick={() => setShown(shown === id ? null : id)}
                >
                  {shown === id ? <EyeOff /> : <Eye />}
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {shown === id ? "Hide prompt" : "See prompt"}
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Copy prompt"
                  onClick={async () => {
                    await copyToClipboard(prompt);
                    toast.success("Prompt copied");
                  }}
                >
                  <Copy />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Copy prompt</TooltipContent>
            </Tooltip>
          </div>
          {shown === id ? (
            <pre className="mt-2 rounded-md bg-muted p-3 font-mono text-xs break-words whitespace-pre-wrap">
              {prompt}
            </pre>
          ) : null}
        </div>
      ))}
    </StandardDialog>
  );
}
