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
import {
  DreamerCard,
  DreamerSection,
  MonoChip,
} from "../../../../_parts/dreamer-ui";
import type {
  DreamerHostResult,
  DreamerToolCall,
  DreamerTrajectory,
  DreamerTrajectoryTurn,
  DreamerTurnFailure,
  DreamerTurnInputMessage,
} from "../../../../_parts/dreamer.query";
import { SKIP_REASON_LABELS } from "../../../../_parts/dreamer.utils";
import { OutcomeBadge, tokensLabel } from "./scope-list";
import { hostStatus, markRepeats, readableText } from "./trajectory.utils";

/** A scope's trajectory: how it ended, then each turn in the order kept. */
export function TrajectoryTimeline({
  trajectory,
}: {
  trajectory: DreamerTrajectory;
}) {
  const turns = markRepeats(trajectory.turns);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <DreamerSection label="Outcome">
        <Outcome trajectory={trajectory} />
      </DreamerSection>
      <DreamerSection label="Turns">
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
      </DreamerSection>
    </div>
  );
}

// === internal ===

function Outcome({ trajectory }: { trajectory: DreamerTrajectory }) {
  const { outcome } = trajectory;
  return (
    <DreamerCard className="flex flex-col gap-3 p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <OutcomeBadge outcome={outcome} />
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
                    href={`/dreamer/insights/${item.insight_id}`}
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
    </DreamerCard>
  );
}

function Turn({
  turn,
  repeat,
  first,
}: {
  turn: DreamerTrajectoryTurn;
  repeat: boolean;
  first: boolean;
}) {
  const { output } = turn;
  return (
    <DreamerCard className="flex flex-col gap-3 p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">#{turn.ordinal}</span>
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
    </DreamerCard>
  );
}

const FAILURE_LABELS: Record<DreamerTurnFailure, string> = {
  model_failed: "The model failed to answer.",
  truncated: "The answer was cut off.",
  unstorable: "The answer could not be stored.",
};

/**
 * A turn's messages with stable keys: a tool result by its call id, the
 * host's own messages (the brief; after a summary, the summary) by their
 * place among them. A kept turn never changes, so places never move.
 */
function keyedInput(input: DreamerTurnInputMessage[]) {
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
  message: DreamerTurnInputMessage;
  first: boolean;
}) {
  switch (message.role) {
    case "user":
      return (
        <Folded label={first ? "Brief" : "Message"} text={message.content} />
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
          text={message.content}
        />
      );
  }
}

/** A tool call the answer made, and what the host answered it with. */
function ToolCall({
  call,
  hostResult,
}: {
  call: DreamerToolCall;
  hostResult: DreamerHostResult | undefined;
}) {
  return (
    <div className="flex flex-col gap-1 rounded-md border bg-muted/30 p-2">
      <Folded
        label={
          <span>
            Calls <span className="font-mono">{call.name}</span>
          </span>
        }
        text={JSON.stringify(call.arguments, null, 2)}
      />
      {hostResult && <HostResult hostResult={hostResult} />}
    </div>
  );
}

function HostResult({ hostResult }: { hostResult: DreamerHostResult }) {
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
      <Folded
        label="Host answer"
        text={JSON.stringify(hostResult.result, null, 2)}
      />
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

/** Long text behind its label, closed at first; open, it scrolls in place. */
function Folded({ label, text }: { label: ReactNode; text: string }) {
  return (
    <Collapsible className="group/folded flex flex-col gap-1">
      <CollapsibleTrigger asChild>
        <Button variant="ghost" size="xs" className="w-fit">
          <ChevronRight className="transition-transform group-data-[state=open]/folded:rotate-90" />
          <span>{label}</span>
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 font-mono text-xs">
          {readableText(text)}
        </pre>
      </CollapsibleContent>
    </Collapsible>
  );
}
