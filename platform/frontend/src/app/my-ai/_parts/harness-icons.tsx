"use client";

import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { ClientIcon } from "../../connection/client-icon";
import { CONNECT_CLIENTS } from "../../connection/clients";
import { HARNESS_LABEL, type HarnessId } from "./my-ai.utils";

/** The logos of the harnesses that have a server or a skill. */
export function HarnessIcons({ ids }: { ids: HarnessId[] }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {ids.map((id) => {
        const client = CONNECT_CLIENTS.find(
          (option) => option.id === CLIENT_OF[id],
        );
        return (
          <Tooltip key={id}>
            <TooltipTrigger asChild>
              <span>{client && <ClientIcon client={client} size={22} />}</span>
            </TooltipTrigger>
            <TooltipContent>{HARNESS_LABEL[id]}</TooltipContent>
          </Tooltip>
        );
      })}
    </span>
  );
}

const CLIENT_OF: Record<HarnessId, string> = {
  claude_code: "claude-code",
  codex: "codex",
};
