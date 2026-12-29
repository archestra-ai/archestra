"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import {
  isAgentBridgeRunEnded,
  useAgentBridgeRun,
  useSendAgentBridgeRunInput,
  useStopAgentBridgeRun,
} from "@/lib/agent-bridge.query";
import { cn } from "@/lib/utils/tailwind";
import { RunStatusBadge } from "./run-status-badge";
import { buildTranscript, type TranscriptEntry } from "./run-transcript.utils";

const ENTRY_CLASSES: Record<TranscriptEntry["kind"], string> = {
  assistant: "text-foreground",
  tool: "font-mono text-xs text-muted-foreground",
  result: "rounded-md bg-muted px-3 py-2 text-foreground",
  error: "rounded-md bg-destructive/10 px-3 py-2 text-destructive",
  output: "font-mono text-xs text-foreground",
};

/** One run: what the harness did, a box to write back, and a stop button. */
export function RunPanel({ runId }: { runId: string | null }) {
  const { data: run } = useAgentBridgeRun(runId);
  const sendInput = useSendAgentBridgeRunInput();
  const stopRun = useStopAgentBridgeRun();
  const [text, setText] = useState("");
  const endRef = useRef<HTMLDivElement>(null);

  const transcript = useMemo(
    () => buildTranscript(run?.events ?? []),
    [run?.events],
  );
  // Follow the newest line as the harness works.
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "nearest" });
  }, [transcript.length]);

  if (!runId || !run) {
    return (
      <Card>
        <CardContent className="py-12 text-center text-sm text-muted-foreground">
          Start a run, or pick one, to see what the harness does.
        </CardContent>
      </Card>
    );
  }

  const ended = isAgentBridgeRunEnded(run);
  const send = async () => {
    const message = text.trim();
    if (!message) return;
    await sendInput.mutateAsync({ runId: run.id, text: message });
    setText("");
  };

  return (
    <Card className="min-h-[32rem]">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          {run.harness}
          <RunStatusBadge status={run.status} />
        </CardTitle>
        <CardDescription className="break-all">
          {run.workspace}
          {run.sessionId ? ` · session ${run.sessionId}` : ""}
        </CardDescription>
        {!ended && (
          <CardAction>
            <Button
              size="sm"
              variant="outline"
              onClick={() => stopRun.mutate(run.id)}
              disabled={stopRun.isPending}
            >
              Stop
            </Button>
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-4">
        <div className="flex max-h-[60vh] min-h-48 flex-col gap-2 overflow-y-auto">
          {transcript.length === 0 && !ended && (
            <p className="text-sm text-muted-foreground">
              Waiting for the harness…
            </p>
          )}
          {transcript.map((entry) => (
            <p
              key={entry.key}
              className={cn(
                "text-sm whitespace-pre-wrap break-words",
                ENTRY_CLASSES[entry.kind],
              )}
            >
              {entry.text}
            </p>
          ))}
          {run.error && (
            <p className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {run.error}
            </p>
          )}
          <div ref={endRef} />
        </div>
        {!ended && (
          <div className="flex items-end gap-2">
            <Textarea
              value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  void send();
                }
              }}
              placeholder="Write a follow-up…"
              rows={2}
            />
            <Button
              onClick={send}
              disabled={!text.trim() || sendInput.isPending}
            >
              Send
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
