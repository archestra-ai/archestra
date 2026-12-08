"use client";

import { Terminal } from "lucide-react";
import type { ComponentProps } from "react";
import { CopyableCode } from "@/components/copyable-code";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";

/** The button that shows the command connecting the CLI to this address. */
export function RoomConnectPopover({
  align = "start",
  ...button
}: { align?: "start" | "end" } & ComponentProps<typeof Button>) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button size="sm" {...button}>
          <Terminal />
          <span>Connect the CLI</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align={align} className="w-96 space-y-1.5">
        <div className="text-xs text-muted-foreground">
          Once on each machine, connect the archestra CLI to this address. It
          asks for your API key: it reads the key from standard input, or from
          ARCHESTRA_API_KEY.
        </div>
        <CopyableCode
          value={`archestra rooms connect --url ${window.location.origin}`}
          toastMessage="Connect command copied"
        />
      </PopoverContent>
    </Popover>
  );
}
