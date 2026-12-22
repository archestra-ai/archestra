"use client";

import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import Link from "@/components/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { formatJsonPreview } from "@/lib/chat/format-json-preview";
import {
  NocturneCard,
  NocturneSection,
  MonoChip,
} from "../../../../_parts/nocturne-ui";
import type {
  NocturneHostResult,
  NocturneToolCall,
  NocturneTrajectory,
  NocturneTrajectoryTurn,
  NocturneTurnFailure,
  NocturneTurnInputMessage,
} from "../../../../_parts/nocturne.query";
import { SKIP_REASON_LABELS } from "../../../../_parts/nocturne.utils";
import { OutcomeBadge, tokensLabel } from "./scope-list";
import { hostStatus, markRepeats } from "./trajectory.utils";

/** A scope's trajectory: how it ended, then each turn in the order kept. */
export function TrajectoryTimeline({
  trajectory,
  runActive,
}: {
  trajectory: NocturneTrajectory;
  runActive: boolean;
}) {
  const turns = markRepeats(trajectory.turns);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <NocturneSection label="Outcome">
        <Outcome trajectory={trajectory} runActive={runActive} />
      </NocturneSection>
      <NocturneSection label="Turns">
        {turns.length === 0 ? (
          <p className="text-sm text-muted-foreground">No turns kept.</p>
        ) : (
          <ol className="flex flex-col gap-3">
            {turns.map(({ turn, repeat }, index) => (
              <li key={turn.id}>
                <Turn turn={turn} repeat={repeat} first={index === 0} />
              </li>
            ))}
          </ol>
        )}
      </NocturneSection>
    </div>
  );
}

// === internal ===

function Outcome({
  trajectory,
  runActive,
}: {
  trajectory: NocturneTrajectory;
  runActive: boolean;
}) {
  const { outcome } = trajectory;
  return (
    <NocturneCard className="flex flex-col gap-3 p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <OutcomeBadge outcome={outcome} runActive={runActive} />
        <span className="text-muted-foreground">{tokensLabel(trajectory)}</span>
      </div>
      {outcome?.kind === "done" && outcome.skipped.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">
            Insights it proposed no change for
          </span>
          <ul className="flex flex-col gap-2">
            {outcome.skipped.map((item) => (
              <li key={item.insight_id} className="flex flex-col gap-0.5">
                <span className="flex flex-wrap items-center gap-2">
                  <Link
                    href={`/nocturne/insights/${item.insight_id}`}
                    className="underline-offset-4 hover:underline"
                  >
                    <MonoChip>{item.insight_id}</MonoChip>
                  </Link>
                  <Badge variant="outline">
                    {SKIP_REASON_LABELS[item.category]}
                  </Badge>
                </span>
                <span className="whitespace-pre-line text-muted-foreground">
                  {item.detail}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </NocturneCard>
  );
}

function Turn({
  turn,
  repeat,
  first,
}: {
  turn: NocturneTrajectoryTurn;
  repeat: boolean;
  first: boolean;
}) {
  const { output } = turn;
  return (
    <NocturneCard className="flex flex-col gap-3 p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">#{turn.ordinal}</span>
        {turn.lane && turn.lane !== "main" && (
          <Badge variant="outline">
            Subagent {turn.lane.replace("main.", "")}
          </Badge>
        )}
        {turn.purpose === "compaction" && (
          <Badge variant="secondary">Summary</Badge>
        )}
        {repeat && <Badge variant="outline">Asked again</Badge>}
        {output.kind === "answered" && (
          <span className="text-muted-foreground">
            {tokensLabel(output.usage)}
          </span>
        )}
      </div>
      {turn.input && turn.input.length > 0 && (
        <div className="flex flex-col gap-1">
          {keyedInput(turn.input).map(({ key, message }) => (
            <InputMessage key={key} message={message} first={first} />
          ))}
        </div>
      )}
      {output.kind === "failed" ? (
        <p className="text-destructive">{FAILURE_LABELS[output.reason]}</p>
      ) : (
        <>
          {output.content && (
            <p className="max-h-80 overflow-auto whitespace-pre-wrap break-words">
              {output.content}
            </p>
          )}
          {output.toolCalls.map((call) => (
            <ToolCall
              key={call.id}
              call={call}
              hostResult={turn.hostResults.find(
                (result) => result.callId === call.id,
              )}
            />
          ))}
        </>
      )}
    </NocturneCard>
  );
}

const FAILURE_LABELS: Record<NocturneTurnFailure, string> = {
  model_failed: "The model failed to answer.",
  truncated: "The answer was cut off.",
  unstorable: "The answer could not be stored.",
};

/**
 * A turn's messages with stable keys: a tool result by its call id, the
 * host's own messages (the brief; after a summary, the summary) by their
 * place among them. A kept turn never changes, so places never move.
 */
function keyedInput(input: NocturneTurnInputMessage[]) {
  let userMessages = 0;
  return input.map((message) => ({
    message,
    key:
      message.role === "tool"
        ? `tool:${message.toolCallId}`
        : `user:${userMessages++}`,
  }));
}

/** The brief, or a tool's result the turn was given. */
function InputMessage({
  message,
  first,
}: {
  message: NocturneTurnInputMessage;
  first: boolean;
}) {
  switch (message.role) {
    case "user":
      return (
        <Folded label={first ? "Brief" : "Message"} content={message.content} />
      );
    case "tool":
      return (
        <Folded
          label={
            <span className="flex items-center gap-2">
              <span>
                Result of <span className="font-mono">{message.name}</span>
              </span>
              {message.isError && <Badge variant="destructive">Error</Badge>}
            </span>
          }
          content={message.content}
        />
      );
  }
}

/** A tool call the answer made, and what the host answered it with. */
function ToolCall({
  call,
  hostResult,
}: {
  call: NocturneToolCall;
  hostResult: NocturneHostResult | undefined;
}) {
  return (
    <div className="flex flex-col gap-1 rounded-md border bg-muted/30 p-2">
      <Folded
        label={
          <span>
            Calls <span className="font-mono">{call.name}</span>
          </span>
        }
        content={call.arguments}
      />
      {hostResult && <HostResult hostResult={hostResult} />}
    </div>
  );
}

function HostResult({ hostResult }: { hostResult: NocturneHostResult }) {
  const { status, detail } = hostStatus(hostResult);
  return (
    <div className="flex flex-col gap-1 pl-6">
      <span className="flex min-w-0 flex-wrap items-center gap-2">
        <Badge variant={STATUS_VARIANTS[status]}>{status}</Badge>
        {detail && (
          <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
            {detail}
          </span>
        )}
      </span>
      <Folded label="Host answer" content={hostResult.result} />
    </div>
  );
}

const STATUS_VARIANTS = {
  resolved: "secondary",
  accepted: "default",
  rejected: "destructive",
  abstain: "outline",
  unknown: "outline",
} as const;

/**
 * Long content behind its label, closed at first; open, it scrolls in place.
 * A tool result can run to hundreds of KiB and a scope to hundreds of turns,
 * so the content is formatted only once opened (the closed panel unmounts it).
 */
function Folded({
  label,
  content,
}: {
  label: ReactNode;
  content: string | Record<string, unknown>;
}) {
  return (
    <Collapsible className="group/folded flex flex-col gap-1">
      <CollapsibleTrigger asChild>
        <Button variant="ghost" size="xs" className="w-fit">
          <ChevronRight className="transition-transform group-data-[state=open]/folded:rotate-90" />
          <span>{label}</span>
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <FoldedBody content={content} />
      </CollapsibleContent>
    </Collapsible>
  );
}

/** An object indented; a string indented when it is JSON, else as it is. */
function FoldedBody({
  content,
}: {
  content: string | Record<string, unknown>;
}) {
  const text =
    typeof content === "string"
      ? (formatJsonPreview(content) ?? content)
      : JSON.stringify(content, null, 2);
  return (
    <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 font-mono text-xs">
      {text}
    </pre>
  );
}
