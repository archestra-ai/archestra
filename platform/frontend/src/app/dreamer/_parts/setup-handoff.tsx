"use client";

import { Bot, Copy, Eye, EyeOff } from "lucide-react";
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
import type { DreamerProposal } from "./dreamer.query";
import { setupHandoffPrompt } from "./dreamer.utils";

/**
 * Under a setup change, which no Sink applies: a button that opens the
 * prompt that hands it to the person's coding agent. The prompt stays
 * hidden until they ask to see it, as the prompts that seat a session in a
 * room do; they copy it and paste it into Claude Code or Codex.
 */
export function SetupHandoff({
  proposal,
  label = "Fix with a coding agent",
}: {
  proposal: DreamerProposal;
  label?: string;
}) {
  const appName = useAppName();
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(false);
  const prompt = setupHandoffPrompt({
    proposal,
    appName,
    pageUrl: typeof window === "undefined" ? "" : window.location.href,
  });

  return (
    <div>
      <Button type="button" size="sm" onClick={() => setOpen(true)}>
        <Bot className="size-4" />
        <span>{label}</span>
      </Button>
      <StandardDialog
        open={open}
        onOpenChange={(next) => {
          if (!next) setShown(false);
          setOpen(next);
        }}
        title="Fix it with your coding agent"
        description="Copy the prompt and paste it into your coding agent (Claude Code or Codex)."
        bodyClassName="space-y-2"
      >
        <div className="rounded-lg border p-3">
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1 text-sm font-medium">
              Make this setup change.
            </div>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={shown ? "Hide prompt" : "See prompt"}
                  aria-expanded={shown}
                  onClick={() => setShown(!shown)}
                >
                  {shown ? <EyeOff /> : <Eye />}
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {shown ? "Hide prompt" : "See prompt"}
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
          {shown ? (
            <pre className="mt-2 rounded-md bg-muted p-3 font-mono text-xs break-words whitespace-pre-wrap">
              {prompt}
            </pre>
          ) : null}
        </div>
      </StandardDialog>
    </div>
  );
}
