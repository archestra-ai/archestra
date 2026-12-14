"use client";

import { ResizableRightPanel } from "@/components/chat/resizable-right-panel";
import { ScheduleRunsPanel } from "@/components/scheduled-tasks/schedule-runs-panel";

/**
 * The schedule a runtime session started from, beside its terminal: the same
 * execution history a scheduled chat shows in its Runs tab.
 */
export function AgentRunSchedulePanel({
  scheduledRun,
}: {
  scheduledRun: { id: string; triggerId: string };
}) {
  return (
    <div className="hidden h-full min-h-0 shrink-0 @3xl:flex">
      <ResizableRightPanel>
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <ScheduleRunsPanel
            triggerId={scheduledRun.triggerId}
            currentRunId={scheduledRun.id}
          />
        </div>
      </ResizableRightPanel>
    </div>
  );
}
