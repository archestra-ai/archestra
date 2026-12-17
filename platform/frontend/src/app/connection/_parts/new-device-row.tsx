"use client";

// The last row of the reader's devices: the way to one more. In its order:
// connect this computer, which has the app, then get the app, as a
// download or with the CLI's one command.

import { Download, Plus, SquareTerminal } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { TableCell, TableRow } from "@/components/ui/table";
import { loginCommand } from "@/lib/mcp/mcp-bridge-command";
import { cn } from "@/lib/utils/tailwind";
import { ScriptBlock, useCopy } from "../connect-page-parts";
import { programTargetOs } from "../connect-program.utils";
import { WRAPPED_COMMAND } from "./program-link";
import { useAppWays } from "./use-app-ways";
import type { ConnectOverview } from "./use-connect-overview";

export function NewDeviceRow({ overview }: { overview: ConnectOverview }) {
  const { target, file, connectLink, connect } = useAppWays(overview);
  // The CLI's command shows under the row when the reader asks for it.
  const [cli, setCli] = useState(false);
  const { copied, copy } = useCopy();
  const command = loginCommand(
    window.location.origin,
    programTargetOs(target) === "windows",
  );
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell colSpan={2} className="px-6 py-4 md:px-6">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {/* Where a device has its logo. */}
          <span className="flex size-10 shrink-0 items-center justify-center rounded-[10px] border border-dashed text-muted-foreground">
            <Plus aria-hidden className="size-5" />
          </span>
          <p className="font-semibold">Connect new device</p>
          <div className="ml-auto flex flex-wrap items-center gap-1">
            {connectLink && (
              <Button
                variant="outline"
                size="sm"
                className="mr-1"
                onClick={connect}
              >
                Connect this computer
              </Button>
            )}
            {file && (
              <Button asChild variant="ghost" size="sm">
                <a
                  href={file.href}
                  download={file.fileName}
                  onClick={() => overview.watchForApp()}
                >
                  <Download />
                  <span>Download app</span>
                </a>
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              aria-expanded={cli}
              onClick={() => setCli(!cli)}
            >
              <SquareTerminal />
              <span>CLI install</span>
            </Button>
          </div>
        </div>
        {cli && (
          <ScriptBlock
            command={command}
            copied={copied}
            disabled={false}
            className={cn("mt-3", WRAPPED_COMMAND)}
            onCopy={async () => {
              if (await copy(command)) overview.watchForApp();
            }}
            onSelectionCopy={() => overview.watchForApp()}
          />
        )}
      </TableCell>
    </TableRow>
  );
}
