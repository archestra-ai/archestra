"use client";

import { useAgentsRunOnComputers } from "@/lib/hooks/use-agents-run-on-computers";
import { useAppName } from "@/lib/hooks/use-app-name";

/**
 * What happens when someone gives an agent with a runtime a task, in the
 * four steps a reader needs before the settings below make sense.
 */
export function AgentRuntimeHowItWorks() {
  const appName = useAppName();
  const onComputers = useAgentsRunOnComputers();
  const steps = [
    {
      title: "Someone gives it a task",
      body: onComputers
        ? `In ${appName} chat, or a Slack thread.`
        : `In ${appName} chat, a Slack thread, or handed off from a coding agent on their laptop.`,
    },
    {
      title: "It starts a run",
      body: onComputers
        ? "On that person's computer, in a folder of its own that is kept between messages."
        : "In its own container. Live terminal, files kept between messages.",
    },
    {
      title: `Through ${appName}`,
      body: "Model calls go through the LLM proxy, tools through the MCP gateway. Logged and guarded.",
    },
    {
      title: "The result returns where it started",
      body: onComputers
        ? "The same chat or thread. The files stay on the computer."
        : "The same chat or thread, or as a patch back on the laptop.",
    },
  ];
  return (
    <section
      aria-label="How it works"
      className="grid gap-4 rounded-lg bg-muted p-4 sm:grid-cols-2 lg:grid-cols-4"
    >
      {steps.map((step) => (
        <div key={step.title} className="space-y-1">
          <p className="text-sm font-medium">{step.title}</p>
          <p className="text-xs leading-5 text-muted-foreground">{step.body}</p>
        </div>
      ))}
    </section>
  );
}
