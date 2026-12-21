"use client";

import { useState } from "react";
import { PageLayout } from "@/components/page-layout";
import { Computers } from "./_parts/computers";
import { RunPanel } from "./_parts/run-panel";
import { RunsList } from "./_parts/runs-list";
import { StartRunForm } from "./_parts/start-run-form";

/**
 * Agent bridge (proof of concept): start a coding harness on your own
 * computer from here, read what it does and write back to it.
 */
export default function AgentBridgePage() {
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);

  return (
    <PageLayout
      title="Agent bridge"
      description="Run Claude Code or Codex on your own computer from here. The computer connects out to this deployment, so it works when the deployment cannot reach it."
    >
      <div className="grid gap-6 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
        <div className="flex flex-col gap-6">
          <Computers />
          <StartRunForm onStarted={setSelectedRunId} />
          <RunsList selectedRunId={selectedRunId} onSelect={setSelectedRunId} />
        </div>
        <RunPanel runId={selectedRunId} />
      </div>
    </PageLayout>
  );
}
