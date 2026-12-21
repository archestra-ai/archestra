"use client";

import { Laptop } from "lucide-react";
import { useState } from "react";
import { CopyableCode } from "@/components/copyable-code";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  useAgentBridgeHosts,
  useCreateAgentBridgeHostToken,
} from "@/lib/agent-bridge.query";

/** The person's connected computers, and how to connect one more. */
export function Computers() {
  const { data: hosts, isLoading, isError } = useAgentBridgeHosts();
  const createToken = useCreateAgentBridgeHostToken();
  const [command, setCommand] = useState<string | null>(null);

  const connect = async () => {
    const result = await createToken.mutateAsync("My computer");
    if (!result) return;
    setCommand(
      [
        `ARCHESTRA_AGENT_BRIDGE_TOKEN=${result.token} \\`,
        "  node platform/tools/agent-bridge-host/host.mjs \\",
        `  --url ${window.location.origin} --workspace ~/code \\`,
        "  --agent-runs ~/agent-runs",
      ].join("\n"),
    );
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Computers</CardTitle>
        <CardDescription>
          Only you can see your computers and start runs on them.
        </CardDescription>
        <CardAction>
          <Button
            size="sm"
            variant="outline"
            onClick={connect}
            disabled={createToken.isPending}
          >
            Connect a computer
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {command && (
          <div className="flex flex-col gap-2">
            <p className="text-sm text-muted-foreground">
              Run this in a checkout of the repository on the computer. It needs
              Node 22 or newer. The token is shown once;{" "}
              <code>--workspace</code> is the folder runs may work in.{" "}
              <code>--agent-runs</code> also lets Agents you start work on this
              computer, each in its own folder there; leave it out to keep them
              off.
            </p>
            <CopyableCode value={command}>
              <pre className="text-xs whitespace-pre-wrap break-all">
                {command}
              </pre>
            </CopyableCode>
          </div>
        )}
        {isError && (
          <p className="text-sm text-destructive">
            Could not read your computers. Trying again.
          </p>
        )}
        {!isLoading && !isError && hosts?.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No computer is connected right now.
          </p>
        )}
        {hosts?.map((host) => (
          <div key={host.id} className="flex items-start gap-3">
            <Laptop className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{host.name}</span>
                <span className="text-xs text-muted-foreground">
                  {host.platform}
                </span>
                {host.agentRuns && <Badge variant="outline">Agent runs</Badge>}
              </div>
              <div className="mt-1 flex flex-wrap gap-1">
                {host.harnesses.map((harness) => (
                  <Badge
                    key={harness.name}
                    variant={harness.available ? "secondary" : "outline"}
                  >
                    {harness.name}
                    {!harness.available && <span> (not installed)</span>}
                  </Badge>
                ))}
              </div>
              <p className="mt-1 truncate text-xs text-muted-foreground">
                {host.workspaces.join(", ")}
              </p>
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
