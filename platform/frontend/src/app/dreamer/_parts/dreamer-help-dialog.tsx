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
import {
  DREAMER_MINE_COMMAND,
  DREAMER_ON_COMMAND,
  dreamerSendPrompt,
} from "./dreamer.utils";

/** Opens the dialog below: in the page header and in an empty Records tab. */
export function HowToSendButton({ onClick }: { onClick: () => void }) {
  return (
    <Button variant="outline" size="sm" onClick={onClick}>
      How to send sessions?
    </Button>
  );
}

/**
 * The commands that send a machine's sessions: install the CLI, turn the
 * dreamer on in its config file, connect, then send.
 */
export function DreamerHowToSendDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const appName = useAppName();
  const { data: organization } = useOrganization();
  const baseUrl = useConnectionBaseUrl(organization?.connectionBaseUrls);
  const [windows, setWindows] = useState(false);
  useEffect(() => setWindows(detectPlatform() === "windows"), []);
  // The address the install command gives the CLI: the connect command takes
  // the same one.
  const origin = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  const installCommand = bridgeCommand(baseUrl, windows);
  const connectCommand = `archestra dreamer connect --url ${origin}`;
  const [copied, setCopied] = useState(false);
  const copyAsPrompt = async () => {
    await copyToClipboard(
      dreamerSendPrompt(appName, installCommand, connectCommand),
    );
    setCopied(true);
    toast.success("Prompt copied");
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <StandardDialog
      open={open}
      onOpenChange={onOpenChange}
      title="How to send sessions?"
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
        2. Turn the dreamer on for this machine
      </div>
      <p className="text-sm text-muted-foreground">
        This adds two lines to the config file of the CLI,{" "}
        <Code>~/.archestra/config.yaml</Code>.
      </p>
      <CopyableCode
        value={DREAMER_ON_COMMAND}
        toastMessage="Command copied"
        className="items-start"
      >
        <pre className="font-mono text-xs break-words whitespace-pre-wrap">
          {DREAMER_ON_COMMAND}
        </pre>
      </CopyableCode>
      <div className="text-sm font-medium">3. Connect it</div>
      <CopyableCode
        value={connectCommand}
        toastMessage="Connect command copied"
      />
      <p className="text-sm text-muted-foreground">It asks for your API key.</p>
      <div className="text-sm font-medium">4. Send your sessions</div>
      <CopyableCode
        value={DREAMER_MINE_COMMAND}
        toastMessage="Command copied"
      />
      <p className="text-sm text-muted-foreground">
        It says which sessions it skips and asks y/n before it starts. Skipped
        and never sent: sessions about health or medical data, personal data,
        personal or family life, personal or company finances, or internal
        company matters such as how someone works.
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
