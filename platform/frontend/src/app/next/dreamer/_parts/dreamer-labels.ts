import { format } from "date-fns/format";
import type { DreamerRun } from "@/app/dreamer/_parts/dreamer.query";
import {
  costLabel,
  countLabel,
  shortSha,
} from "@/app/dreamer/_parts/dreamer.utils";

/** "Run 3, 14 Dec 10:42" */
export function runName(run: DreamerRun): string {
  return `Run ${run.seq}, ${format(new Date(run.startedAt), "d MMM HH:mm")}`;
}

/**
 * Where the run is, as a phrase: "Queued", "Curator, 12 model calls, 300
 * pieces", "Done, 41 model calls, 300 pieces, pipeline 3f2a9c1",
 * "Failed: <error>". A done run keeps its note of what it could not finish.
 */
export function runFacts(run: DreamerRun): string {
  if (run.status === "failed") return `Failed: ${run.error ?? "unknown error"}`;
  if (run.status === "queued") return "Queued";
  const cost = costLabel(run.costUsd);
  if (run.status === "running" && run.stage === "miner") {
    return [
      `Reading sessions, ${run.sessionsMined} of ${run.sessions ?? 0}`,
      cost && `${cost} spent`,
    ]
      .filter(Boolean)
      .join(", ");
  }
  const step =
    run.status === "done"
      ? "Done"
      : run.stage === "curator"
        ? "Curator"
        : run.stage === "grouper"
          ? "Grouper"
          : "Reading sessions";
  return [
    step,
    countLabel(run.callsDone, "model call", "model calls"),
    run.sessions !== null && countLabel(run.sessions, "piece", "pieces"),
    cost && `${cost} spent`,
    `pipeline ${shortSha(run.pipelineVersion)}`,
  ]
    .filter(Boolean)
    .join(", ")
    .concat(run.status === "done" && run.error ? `. ${run.error}` : "");
}

/** "1,914"; "–" while it isn't known. */
export function figure(value: number | null | undefined): string {
  return value === null || value === undefined
    ? "–"
    : value.toLocaleString("en-US");
}
