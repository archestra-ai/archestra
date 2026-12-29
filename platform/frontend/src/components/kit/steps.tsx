import { Check } from "lucide-react";
import type * as React from "react";

import { cn } from "@/lib/utils/tailwind";

/**
 * Numbered steps down the page, each with its content under its title: how
 * to connect (endpoint, authentication, send a request). A 24px numbered
 * circle per step on a thin rail; a done step shows a check.
 */
function Steps({ className, ...props }: React.ComponentProps<"ol">) {
  return (
    <ol
      data-kit
      data-slot="steps"
      className={cn("flex flex-col", className)}
      {...props}
    />
  );
}

function Step({
  number,
  title,
  done = false,
  children,
  className,
}: {
  number: number;
  title: React.ReactNode;
  done?: boolean;
  children?: React.ReactNode;
  className?: string;
}) {
  const spoken = done ? `Step ${number}, done: ` : `Step ${number}: `;
  return (
    <li
      data-kit
      data-slot="step"
      data-done={done || undefined}
      className={cn("group/step relative flex gap-3 pb-6 last:pb-0", className)}
    >
      {/* The rail to the next step. */}
      <span
        aria-hidden
        className="absolute top-8 bottom-1 left-3 w-px -translate-x-1/2 bg-border group-last/step:hidden"
      />
      <span
        aria-hidden
        className={cn(
          "flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-medium tabular-nums",
          done
            ? "border-transparent bg-strong text-background"
            : "bg-card text-foreground",
        )}
      >
        {done ? <Check className="size-3.5" /> : number}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex min-h-6 items-center text-sm font-medium text-strong">
          <span className="sr-only">{spoken}</span>
          {title}
        </div>
        {children && <div className="min-w-0 text-sm">{children}</div>}
      </div>
    </li>
  );
}

/**
 * Where a multi-step dialog is: "Organization, GitHub App, Access" in a row,
 * numbered, the current one strong, the ones before it checked. The labels
 * drop on a narrow dialog and only the numbers stay.
 */
function Stepper({
  steps,
  current,
  className,
}: {
  steps: string[];
  /** The step shown, from 0. */
  current: number;
  className?: string;
}) {
  return (
    <ol
      data-kit
      data-slot="stepper"
      aria-label="Steps"
      className={cn("@container flex min-w-0 items-center gap-2", className)}
    >
      {steps.map((label, index) => {
        const done = index < current;
        const here = index === current;
        return (
          <li
            key={label}
            aria-current={here ? "step" : undefined}
            className="flex min-w-0 items-center gap-2 not-last:flex-1"
          >
            <span
              aria-hidden
              className={cn(
                "flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-medium tabular-nums",
                done || here
                  ? "border-transparent bg-strong text-background"
                  : "bg-card text-muted-foreground",
              )}
            >
              {done ? <Check className="size-3.5" /> : index + 1}
            </span>
            <span
              className={cn(
                "sr-only truncate text-sm whitespace-nowrap @md:not-sr-only",
                here ? "font-medium text-strong" : "text-muted-foreground",
              )}
            >
              {label}
              {done && <span className="sr-only">, done</span>}
            </span>
            {index < steps.length - 1 && (
              <span aria-hidden className="h-px min-w-4 flex-1 bg-border" />
            )}
          </li>
        );
      })}
    </ol>
  );
}

export { Step, Stepper, Steps };
