import { useCallback, useEffect, useState } from "react";
import type { NocturneRun } from "./nocturne.query";
import { type FirstRunState, firstRunState } from "./nocturne.utils";

/** How long the first run's page says it is done before the lists take over. */
const DONE_MOMENT_MS = 4_000;

/**
 * What the local app shows before its lists (`firstRunState`), and for a
 * moment after the first run it showed going ends well: `done`, with
 * `dismiss` to go to the lists at once. Null: the lists.
 */
export function useFirstRun(runs: NocturneRun[] | undefined): FirstRun | null {
  const state = firstRunState(runs);
  // The run this page showed going: only its end is a moment to show.
  const [watched, setWatched] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  if (state?.kind === "running" && watched !== state.run.id) {
    setWatched(state.run.id);
    setDismissed(false);
  }
  const finished =
    state === null && watched !== null && !dismissed
      ? runs?.find((run) => run.id === watched && run.status === "done")
      : undefined;
  const dismiss = useCallback(() => setDismissed(true), []);
  const finishedId = finished?.id;
  useEffect(() => {
    if (!finishedId) return;
    const timer = setTimeout(dismiss, DONE_MOMENT_MS);
    return () => clearTimeout(timer);
  }, [finishedId, dismiss]);
  if (finished) return { kind: "done", run: finished, dismiss };
  return state;
}

export type FirstRun =
  | FirstRunState
  | { kind: "done"; run: NocturneRun; dismiss: () => void };
