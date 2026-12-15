import { Check, LoaderCircle } from "lucide-react";
import { cn } from "@/lib/utils/tailwind";

/** Where one step of a run stands. */
export type Progress = "waiting" | "running" | "done" | "failed";

/** A step's progress, or `action`: it waits for the person. */
type ProgressState = Progress | "action";

/**
 * One row of a checklist that shows a run step by step: its mark, by where
 * the step stands, and what the step is, in a list.
 */
export function ProgressRow({
  state,
  children,
}: {
  state: ProgressState;
  children: React.ReactNode;
}) {
  return (
    <li className="flex items-start gap-3 text-sm">
      {state === "running" ? (
        <LoaderCircle
          className="mt-0.5 size-4 shrink-0 animate-spin text-muted-foreground"
          aria-label="In progress"
        />
      ) : state === "done" ? (
        <Check
          className="mt-0.5 size-4 shrink-0 text-emerald-600"
          aria-label="Done"
        />
      ) : state === "failed" || state === "action" ? (
        <span className="mt-1 flex size-4 shrink-0 items-center justify-center">
          <span className="size-2 rounded-full bg-amber-500" />
          <span className="sr-only">
            {state === "failed" ? "Failed" : "Action needed"}
          </span>
        </span>
      ) : (
        <span className="mt-1 flex size-4 shrink-0 items-center justify-center">
          <span className="size-1.5 rounded-full bg-muted-foreground/40" />
        </span>
      )}
      <span className={cn(state === "waiting" && "text-muted-foreground")}>
        {children}
      </span>
    </li>
  );
}
