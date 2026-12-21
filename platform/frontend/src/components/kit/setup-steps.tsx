"use client";

import { CircleCheck } from "lucide-react";
import * as React from "react";
import { Button } from "@/components/kit/button";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import Link from "@/components/link";

/** One thing left before the page gives its value. */
type SetupStep = {
  id: string;
  icon: React.ReactNode;
  title: string;
  /** What doing it gets you, in one sentence (may lead with small marks). */
  description: React.ReactNode;
  done: boolean;
  /**
   * The one control that does the step. It gets the variant to draw:
   * `primary` for the first open step, so the brown button on the screen is
   * always the next step of the golden path.
   */
  action: (variant: "primary" | "secondary") => React.ReactNode;
  /** Where a done step is changed, shown with "Show completed". */
  manageHref?: string;
};

/**
 * "Complete setup": the shortest path to the page's value, one row per step
 * in order, each with the control that does it. The first open step's
 * control is the screen's primary button; while any step is open, nothing
 * else on the page should be primary (see `setupOpen`). Done steps hide
 * behind "Show completed"; once every step is done the section goes away.
 * It takes the place of the page's empty state.
 */
function SetupSteps({
  steps,
  title = "Complete setup",
}: {
  steps: SetupStep[];
  title?: string;
}) {
  const [showCompleted, setShowCompleted] = React.useState(false);
  const firstOpen = steps.find((step) => !step.done);
  if (!firstOpen) return null;
  const anyDone = steps.some((step) => step.done);
  const shown = showCompleted ? steps : steps.filter((step) => !step.done);
  return (
    <Section
      title={title}
      aside={
        anyDone && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="ml-auto"
            aria-pressed={showCompleted}
            onClick={() => setShowCompleted((value) => !value)}
          >
            {showCompleted ? "Hide completed" : "Show completed"}
          </Button>
        )
      }
    >
      <RowList>
        {shown.map((step) => (
          <RowListItem
            key={step.id}
            icon={
              step.done ? (
                <CircleCheck className="text-success" aria-label="Done" />
              ) : (
                step.icon
              )
            }
            title={step.title}
            wrap
            description={step.done ? "Done" : step.description}
            trailing={
              step.done ? (
                step.manageHref && (
                  <Button asChild variant="ghost">
                    <Link href={step.manageHref}>Manage</Link>
                  </Button>
                )
              ) : (
                <div className="flex flex-wrap justify-end gap-2">
                  {step.action(step === firstOpen ? "primary" : "secondary")}
                </div>
              )
            }
          />
        ))}
      </RowList>
    </Section>
  );
}

/** Whether any step is left: the page's own buttons then stay secondary. */
function setupOpen(steps: SetupStep[] | null): boolean {
  return !!steps?.some((step) => !step.done);
}

export { SetupSteps, setupOpen, type SetupStep };
