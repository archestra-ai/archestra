"use client";

// The last row of the reader's devices: the way to one more. "Connect new
// device" is a button that connects this computer, which has the app. At
// the right the row gets the app: as a download, or with the CLI's one
// command.

import { Download, Plus, SquareTerminal } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { TableCell, TableRow } from "@/components/ui/table";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useDesktopDeviceSetupCode } from "@/lib/desktop-device.query";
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
  // The command signs in with this code, with no browser: fetched once the
  // reader asks for the command.
  const { data: setupCode } = useDesktopDeviceSetupCode({
    enabled: cli,
    command: "login",
  });
  const command = loginCommand(
    window.location.origin,
    programTargetOs(target) === "windows",
    setupCode ?? undefined,
  );
  const label = (
    <>
      {/* Where a device has its logo. */}
      <span className="flex size-10 shrink-0 items-center justify-center text-muted-foreground">
        <Plus aria-hidden className="size-5" />
      </span>
      <span className="font-semibold">Connect new device</span>
    </>
  );
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell colSpan={2} className="px-6 py-4 md:px-6">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {connectLink ? (
            // The row's own action: it connects this computer, which has
            // the app. Its box shows only under the pointer: as tall as the
            // logo of a device, and from that logo's left edge.
            <UnstyledButton
              onClick={connect}
              className="flex h-10 items-center gap-3 rounded-[10px] border border-transparent pr-4 text-left transition-colors hover:border-border hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              {label}
            </UnstyledButton>
          ) : (
            <div className="flex h-10 items-center gap-3">{label}</div>
          )}
          <div className="ml-auto flex flex-wrap items-center gap-1">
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
