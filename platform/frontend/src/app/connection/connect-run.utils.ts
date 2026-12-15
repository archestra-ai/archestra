/**
 * The Connect page's one button for an app the `archestra` program sets up:
 * the waits after the click, the browser that has seen the program before,
 * the words for where the browser put the download, and the steps of the
 * connect as the page shows them.
 */

import {
  type ConnectRun,
  signInOverdue,
} from "@/lib/client-connection-run.query";

/**
 * How long the page waits for the program to take the click's run before it
 * downloads the program: within the click's activation, so that the browser
 * counts the download as the click's.
 */
export const DOWNLOAD_AFTER_MS = 2500;

/**
 * How long the page waits for the program to take the click's run when it
 * downloads nothing itself. Then the wait is over, and the Connect button's
 * spinner stops.
 */
export const WAIT_OVER_AFTER_MS = 5000;

/**
 * Whether the program on this computer took a run from this browser profile
 * before: its links work here, so a click downloads nothing by itself.
 */
export function programTookRunHere(): boolean {
  try {
    return window.localStorage.getItem(TOOK_RUN_KEY) === "1";
  } catch {
    return false;
  }
}

export function rememberProgramTookRun(): void {
  try {
    window.localStorage.setItem(TOOK_RUN_KEY, "1");
  } catch {
    // Without storage the page waits and downloads again next time.
  }
}

/** What the page reads of a run; a run the server forgot reads as expired. */
export type RunView = Pick<
  ConnectRun,
  "state" | "plan" | "result" | "approvedByAnotherAccount" | "reconnect"
>;

export type RunStepState = "next" | "working" | "done" | "attention" | "failed";

export type RunPart = NonNullable<
  NonNullable<ConnectRun["result"]>["parts"]
>[number];

export interface RunStep {
  id: "approve" | "setup" | "signIn";
  label: string;
  state: RunStepState;
  /** The state in words, beside the label; none for a step not reached. */
  status: string | null;
  /** The parts of the setup, as the program reported them. */
  parts?: RunPart[];
}

/**
 * Where a run is, for the page:
 * - `working`: a step is under way.
 * - `connected`: set up, and signed in or with no sign-in.
 * - `signInNeeded`: set up; the sign-in did not finish.
 * - `declined`, `expired`, `failed`: it ended without the setup.
 * - `approvedByAnotherAccount`: another account approved it, so the app
 *   connects to that account.
 */
export type RunOutcome =
  | "working"
  | "connected"
  | "signInNeeded"
  | "declined"
  | "approvedByAnotherAccount"
  | "expired"
  | "failed";

export function runOutcome(run: RunView, now = Date.now()): RunOutcome {
  switch (run.state) {
    case "declined":
      return run.approvedByAnotherAccount
        ? "approvedByAnotherAccount"
        : "declined";
    case "expired":
    case "failed":
      return run.state;
    case "done": {
      const signIn = run.result?.signIn?.state;
      if (signIn === undefined || signIn === "done") return "connected";
      if (signIn === "needed" && !waitsForNoSignIn(run, now)) return "working";
      return "signInNeeded";
    }
    default:
      return "working";
  }
}

/**
 * Whether a sign-in to the MCP gateway ends the run's connect: as the plan
 * of its app says once the program redeemed it, else as the page's choices
 * suggest.
 */
export function runSignInExpected(run: RunView, fromChoices: boolean) {
  return run.plan ? run.plan.signIn !== null : fromChoices;
}

/**
 * The steps of a run, in their order: the approval in the browser tab the
 * program opens, the setup on this computer with its parts, and the sign-in
 * to the MCP gateway when the setup has one. Steps after one that failed are
 * left out. A connect again with the setup the program kept has no approval
 * and opens no tab: its steps are the setup, and the sign-in once the
 * program reports it.
 */
export function runSteps(params: {
  run: RunView;
  appLabel: string;
  /** The page's choices include the MCP gateway, whose sign-in ends the connect. */
  signInExpected: boolean;
  now?: number;
}): RunStep[] {
  const { run, appLabel, now = Date.now() } = params;
  const signInExpected = runSignInExpected(run, params.signInExpected);
  const approve: RunStep = {
    id: "approve",
    label: "Approve in the tab that opens",
    state: "working",
    status: "Waiting for you",
  };
  const setup: RunStep = {
    id: "setup",
    label: `Set up ${appLabel} on this computer`,
    state: "next",
    status: null,
  };
  const signIn: RunStep = {
    id: "signIn",
    label: "Sign in to the MCP gateway in the tab that opens",
    state: "next",
    status: null,
  };
  const withSignIn = (steps: RunStep[]) =>
    signInExpected && !run.reconnect ? [...steps, signIn] : steps;
  const approved: RunStep[] = run.reconnect
    ? []
    : [{ ...approve, state: "done", status: "Approved" }];

  switch (run.state) {
    case "declined":
      return [
        run.approvedByAnotherAccount
          ? {
              ...approve,
              state: "attention",
              status: "Approved by another account",
            }
          : { ...approve, state: "failed", status: "Not approved" },
      ];
    case "expired":
      return [{ ...approve, state: "failed", status: "Timed out" }];
    case "working":
      return withSignIn([
        ...approved,
        { ...setup, state: "working", status: "In progress" },
      ]);
    case "failed":
      return [
        ...approved,
        {
          ...setup,
          state: "failed",
          status: "Failed",
          parts: run.result?.parts,
        },
      ];
    case "done": {
      const steps: RunStep[] = [
        ...approved,
        {
          ...setup,
          state: "done",
          status: "Connected",
          parts: run.result?.parts,
        },
      ];
      const reported = run.result?.signIn?.state;
      // A program that reports no sign-in: the app has none to do.
      if (reported === undefined) return steps;
      if (reported === "done") {
        return [
          ...steps,
          {
            ...signIn,
            // No tab opened for a sign-in that the app kept.
            ...(run.reconnect ? { label: SIGN_IN_NO_TAB } : {}),
            state: "done",
            status: "Signed in",
          },
        ];
      }
      if (reported === "needed" && !waitsForNoSignIn(run, now)) {
        return [
          ...steps,
          { ...signIn, state: "working", status: "Waiting for you" },
        ];
      }
      // No tab opens any more: the card's text says where to sign in.
      return [
        ...steps,
        {
          ...signIn,
          label: SIGN_IN_NO_TAB,
          state: "attention",
          status: "Sign-in needed",
        },
      ];
    }
    default:
      // Taken, or waiting in the approval tab.
      return withSignIn([approve, setup]);
  }
}

/**
 * A part's state in words: the program's own words for it. No row says
 * "Done" or "Set up": it says what the part is now.
 */
export function partStatus(part: RunPart): string {
  return part.state === "done" ? "Connected" : "Needs a step";
}

// ===

/**
 * No sign-in is under way for a run that reported one as needed: the
 * program's sign-in has had its time, or the run started none.
 */
function waitsForNoSignIn(run: RunView, now: number): boolean {
  return run.reconnect === true || signInOverdue(run, now);
}

const SIGN_IN_NO_TAB = "Sign in to the MCP gateway";
const TOOK_RUN_KEY = "connect-program-took-run";
