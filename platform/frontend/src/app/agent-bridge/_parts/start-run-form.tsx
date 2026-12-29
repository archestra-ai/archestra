"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  useAgentBridgeHosts,
  useStartAgentBridgeRun,
} from "@/lib/agent-bridge.query";

const PERMISSION_MODES = [
  { value: "default", label: "Ask (read-only tools run, the rest is refused)" },
  { value: "acceptEdits", label: "Edit files without asking" },
  { value: "plan", label: "Plan only" },
  { value: "bypassPermissions", label: "Run everything without asking" },
] as const;

type PermissionMode = (typeof PERMISSION_MODES)[number]["value"];

/** Starts a harness on one of the person's connected computers. */
export function StartRunForm({
  onStarted,
}: {
  onStarted: (runId: string) => void;
}) {
  const { data: hosts = [] } = useAgentBridgeHosts();
  const startRun = useStartAgentBridgeRun();
  const [hostId, setHostId] = useState("");
  const [harness, setHarness] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [permissionMode, setPermissionMode] =
    useState<PermissionMode>("default");
  const [prompt, setPrompt] = useState("");

  const host = hosts.find((candidate) => candidate.id === hostId) ?? hosts[0];
  const harnesses = host?.harnesses.filter((entry) => entry.available) ?? [];
  const chosenHarness =
    harnesses.find((entry) => entry.name === harness)?.name ??
    harnesses[0]?.name ??
    "";
  const firstWorkspace = host?.workspaces[0] ?? "";

  // A newly picked computer has its own folders: offer its first one.
  useEffect(() => {
    setWorkspace(firstWorkspace);
  }, [firstWorkspace]);

  const canStart =
    Boolean(host && chosenHarness && workspace.trim() && prompt.trim()) &&
    !startRun.isPending;

  const start = async () => {
    if (!host) return;
    const run = await startRun.mutateAsync({
      hostId: host.id,
      harness: chosenHarness,
      workspace: workspace.trim(),
      prompt: prompt.trim(),
      permissionMode,
    });
    if (!run) return;
    setPrompt("");
    onStarted(run.id);
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Start a run</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {hosts.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Connect a computer first.
          </p>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>Computer</Label>
                <Select value={host?.id ?? ""} onValueChange={setHostId}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {hosts.map((entry) => (
                      <SelectItem key={entry.id} value={entry.id}>
                        {entry.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Harness</Label>
                <Select value={chosenHarness} onValueChange={setHarness}>
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="None installed" />
                  </SelectTrigger>
                  <SelectContent>
                    {harnesses.map((entry) => (
                      <SelectItem key={entry.name} value={entry.name}>
                        {entry.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="agent-bridge-workspace">Folder</Label>
              <Input
                id="agent-bridge-workspace"
                value={workspace}
                onChange={(event) => setWorkspace(event.target.value)}
                placeholder="/Users/you/code/project"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>What it may do</Label>
              <Select
                value={permissionMode}
                onValueChange={(value) =>
                  setPermissionMode(value as PermissionMode)
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PERMISSION_MODES.map((mode) => (
                    <SelectItem key={mode.value} value={mode.value}>
                      {mode.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="agent-bridge-prompt">Task</Label>
              <Textarea
                id="agent-bridge-prompt"
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                placeholder="What should it do in this folder?"
                rows={4}
              />
            </div>
            <Button onClick={start} disabled={!canStart} className="self-start">
              {startRun.isPending ? "Starting…" : "Start"}
            </Button>
          </>
        )}
      </CardContent>
    </Card>
  );
}
