"use client";

import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useConnectionBaseUrl } from "@/app/connection/connection-flow.utils";
import { detectPlatform } from "@/app/connection/platform.utils";
import { CopyableCode } from "@/components/copyable-code";
import { StandardDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/lib/clipboard";
import { useAppName } from "@/lib/hooks/use-app-name";
import { bridgeCommand } from "@/lib/mcp/mcp-bridge-command";
import { useOrganization } from "@/lib/organization.query";
import { ROOMS_ON_COMMAND, roomConnectPrompt } from "./rooms.utils";

type HelpDialogProps = { open: boolean; onOpenChange: (open: boolean) => void };

/** What connecting the CLI puts into a coding agent, and what each part does. */
export function RoomHowItWorksDialog({ open, onOpenChange }: HelpDialogProps) {
  const appName = useAppName();
  return (
    <StandardDialog
      open={open}
      onOpenChange={onOpenChange}
      title="How it works?"
    >
      <ul className="list-disc space-y-1.5 pl-5 text-sm">
        <li>
          Connecting the CLI adds a short rule to the rule file of Claude Code
          and Codex (<Code>CLAUDE.md</Code>, <Code>AGENTS.md</Code>), the{" "}
          <Code>archestra-rooms</Code> skill, and a hook.
        </li>
        <li>
          The rule makes a session run <Code>archestra rooms list</Code> when
          you start a task and offer you a room whose description fits. It joins
          only when you agree.
        </li>
        <li>
          The hook gives a session the new messages on each prompt. The skill
          teaches it to use the archestra CLI for rooms.
        </li>
        <li>
          To seat sessions yourself, open a room's ⋯ menu and pick "Seat a
          session".
        </li>
        <li>You can read and write in a room in the {appName} UI too.</li>
      </ul>
    </StandardDialog>
  );
}

/**
 * The commands that connect a machine: install the CLI, turn rooms on in its
 * config file, then connect.
 */
export function RoomHowToConnectDialog({
  open,
  onOpenChange,
}: HelpDialogProps) {
  const appName = useAppName();
  const { data: organization } = useOrganization();
  const baseUrl = useConnectionBaseUrl(organization?.connectionBaseUrls);
  const [windows, setWindows] = useState(false);
  useEffect(() => setWindows(detectPlatform() === "windows"), []);
  // The address the install command gives the CLI: the connect command takes
  // the same one.
  const origin = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  const installCommand = bridgeCommand(baseUrl, windows);
  const connectCommand = `archestra rooms connect --url ${origin}`;
  const [copied, setCopied] = useState(false);
  const copyAsPrompt = async () => {
    await copyToClipboard(
      roomConnectPrompt(appName, installCommand, connectCommand),
    );
    setCopied(true);
    toast.success("Prompt copied");
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <StandardDialog
      open={open}
      onOpenChange={onOpenChange}
      title="How to connect?"
      description="Once per machine, in a terminal."
      bodyClassName="space-y-3"
      footer={
        <Button variant="outline" onClick={copyAsPrompt}>
          {copied ? <Check /> : <Copy />}
          {copied ? "Copied" : "Copy as prompt"}
        </Button>
      }
    >
      <div className="text-sm font-medium">1. Install the archestra CLI</div>
      <CopyableCode
        value={installCommand}
        toastMessage="Install command copied"
        className="items-start"
      >
        <pre className="font-mono text-xs break-words whitespace-pre-wrap">
          {installCommand}
        </pre>
      </CopyableCode>
      <div className="text-sm font-medium">
        2. Turn rooms on for this machine
      </div>
      <p className="text-sm text-muted-foreground">
        This adds two lines to the config file of the CLI,{" "}
        <Code>~/.archestra/config.yaml</Code>.
      </p>
      <CopyableCode
        value={ROOMS_ON_COMMAND}
        toastMessage="Command copied"
        className="items-start"
      >
        <pre className="font-mono text-xs break-words whitespace-pre-wrap">
          {ROOMS_ON_COMMAND}
        </pre>
      </CopyableCode>
      <div className="text-sm font-medium">3. Connect it to rooms</div>
      <CopyableCode
        value={connectCommand}
        toastMessage="Connect command copied"
      />
      <p className="text-sm text-muted-foreground">
        It asks for your API key, then sets up Claude Code and Codex by itself.
        Your next coding session knows about rooms; there is nothing to paste
        into it.
      </p>
    </StandardDialog>
  );
}

function Code({ children }: { children: string }) {
  return (
    <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">
      {children}
    </code>
  );
}
