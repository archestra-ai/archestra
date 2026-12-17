"use client";

// What the organization's workspace does once agents are in it: three
// examples, each with a few lines of what it looks like in use.

import { cn } from "@/lib/utils/tailwind";
import type { ConnectOverview } from "./use-connect-overview";

interface Feature {
  title: string;
  text: string;
  examples: string[];
}

export function FeatureCards({
  overview,
  appName,
  dreamerEnabled,
}: {
  overview: ConnectOverview;
  appName: string;
  /** The deployment runs Dreamer. */
  dreamerEnabled: boolean;
}) {
  const features = featuresOf({ overview, appName, dreamerEnabled });
  return (
    <ul
      aria-label="What your agents get"
      className={cn(
        "grid gap-4 md:grid-cols-2",
        features.length > 2 && "xl:grid-cols-3",
      )}
    >
      {features.map((feature) => (
        <li
          key={feature.title}
          className="rounded-2xl border bg-card p-6 shadow-xs"
        >
          <h2 className="text-xl font-semibold tracking-tight">
            {feature.title}
          </h2>
          <p className="mt-3 text-base leading-relaxed text-foreground/80">
            {feature.text}
          </p>
          <ul className="mt-5 space-y-3 border-t pt-5">
            {feature.examples.map((example) => (
              <li
                key={example}
                className="flex items-baseline gap-3 text-base text-foreground/80"
              >
                <span
                  aria-hidden
                  className="size-1.5 shrink-0 -translate-y-0.5 rounded-full bg-primary/40"
                />
                <span className="min-w-0">{example}</span>
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}

function featuresOf(params: {
  overview: ConnectOverview;
  appName: string;
  dreamerEnabled: boolean;
}): Feature[] {
  const { overview, appName, dreamerEnabled } = params;
  const features: Feature[] = [];
  if (dreamerEnabled)
    features.push({
      title: "Dreamers",
      text: `${appName} reads how you work and suggests better skills, rules and guardrails.`,
      examples: [
        "Analyzing your token spend",
        "Analyzing if your skills are optimal",
        "Analyzing your guardrails",
      ],
    });
  if (overview.skills)
    features.push({
      title: "Skills in every agent",
      text: "A skill written for one agent works in all of them, on every computer.",
      // The organization's most used skills, where it has some.
      examples:
        overview.skills.top.length > 0
          ? overview.skills.top
          : ["Code review checklist", "Write release notes", "SQL style guide"],
    });
  features.push({
    title: "Recurrent tasks",
    text: "Run an agent on a schedule or a trigger and get the result in Slack, Teams or Telegram.",
    examples: [
      "Summarize yesterday's PRs · weekdays 9:00",
      "Morning inbox digest · daily 8:00",
      "Weekly token spend report · Mondays",
    ],
  });
  return features;
}
