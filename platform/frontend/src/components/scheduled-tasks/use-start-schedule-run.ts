"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { runHref } from "@/app/projects/[id]/schedules/[triggerId]/run-row.utils";
import { useResolveRunChat } from "@/components/scheduled-tasks/use-resolve-run-chat";
import { useRouter } from "@/lib/navigation";
import {
  type ScheduleTrigger,
  type ScheduleTriggerRun,
  useRunScheduleTriggerNow,
  useScheduleTriggerRun,
} from "@/lib/schedule-trigger.query";

const RUN_LINK_WAIT_MS = 60_000;

/**
 * Follow the newly created run, never whichever run happens to be latest.
 *
 * Run now returns before the queue picks the run up. The run handler links
 * every Agent Runtime run to its task, and every project run to a chat it
 * creates up front, so wait for that link instead of minting a chat the run
 * never uses. Only a chat run outside a project is opened as a chat right away.
 */
export function useStartScheduleRun(
  triggerId: string,
  schedule: Pick<ScheduleTrigger, "projectId" | "agent"> | null | undefined,
) {
  const linksEveryRun = !!schedule?.projectId || !!schedule?.agent?.usesRuntime;
  const router = useRouter();
  const create = useRunScheduleTriggerNow();
  const { resolve, isResolving } = useResolveRunChat();
  const [awaitedRunId, setAwaitedRunId] = useState<string | null>(null);
  const { data: awaitedRun } = useScheduleTriggerRun(triggerId, awaitedRunId, {
    refetchInterval: 1_000,
  });

  useEffect(() => {
    if (!awaitedRunId) return;
    const timeout = window.setTimeout(() => {
      setAwaitedRunId(null);
      toast.info("Run queued. You can follow it in the run history.");
    }, RUN_LINK_WAIT_MS);
    return () => window.clearTimeout(timeout);
  }, [awaitedRunId]);

  const open = (run: ScheduleTriggerRun) => {
    const step = nextStep({ triggerId, linksEveryRun, run });
    if (step.kind === "navigate") router.push(step.href);
    if (step.kind === "resolve") resolve(triggerId, run.id);
    return step.kind !== "wait";
  };

  useEffect(() => {
    if (!awaitedRun || awaitedRun.id !== awaitedRunId) return;
    const step = nextStep({ triggerId, linksEveryRun, run: awaitedRun });
    if (step.kind === "wait") return;
    setAwaitedRunId(null);
    if (step.kind === "navigate") router.push(step.href);
    else resolve(triggerId, awaitedRun.id);
  }, [awaitedRun, awaitedRunId, triggerId, linksEveryRun, router, resolve]);

  return {
    isPending: create.isPending || isResolving || awaitedRunId !== null,
    start: () =>
      create.mutate(triggerId, {
        onSuccess: (created) => {
          if (created && !open(created)) setAwaitedRunId(created.id);
        },
      }),
  };
}

// A run the handler will link is still being picked up; anything else opens.
function nextStep(params: {
  triggerId: string;
  linksEveryRun: boolean;
  run: ScheduleTriggerRun;
}):
  | { kind: "navigate"; href: string }
  | { kind: "resolve" }
  | { kind: "wait" } {
  const href = runHref({ triggerId: params.triggerId, run: params.run });
  if (href) return { kind: "navigate", href };
  if (params.linksEveryRun && params.run.status === "running") {
    return { kind: "wait" };
  }
  return { kind: "resolve" };
}
