"use client";

// The Connect page's one button for an app the `archestra` program sets up.
// The click makes a connect run and opens the program's link with it. A
// program that takes the run moves the page on to the run's live status.
// When nothing takes it, the page downloads the program (whose download
// record names the run), and the download card above says where the file is.

import {
  type ConnectSetupPart,
  isInstallerClientId,
} from "@archestra/shared/connection-setup";
import { useQueryClient } from "@tanstack/react-query";
import { Check, CircleAlert, Loader2, Plug, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  type ConnectRun,
  connectRunQueryKey,
  readConnectRun,
  useConnectRun,
  useStartConnectRun,
} from "@/lib/client-connection-run.query";
import { cn } from "@/lib/utils/tailwind";
import { SetupActionRow } from "./connect-page-parts";
import { openProgramLink, saveFile } from "./connect-program-setup";
import {
  type AppTarget,
  programDownload,
  programLink,
  type ProgramTarget,
} from "./connect-program.utils";
import {
  DOWNLOAD_AFTER_MS,
  partStatus,
  programTookRunHere,
  type RunPart,
  type RunStep,
  type RunView,
  rememberProgramTookRun,
  runOutcome,
  runSteps,
  WAIT_OVER_AFTER_MS,
} from "./connect-run.utils";

/** The click of the one button, while its setup stays the page's. */
interface ConnectClick {
  /** The setup (app and choices) the click was made for. */
  key: string;
  runId: string;
  /** The page downloaded the program after the click. */
  downloaded: boolean;
  /** The page no longer waits for the program to take the run. */
  waitOver: boolean;
}

/**
 * The one button's click and the run it follows.
 *
 * The page waits `DOWNLOAD_AFTER_MS` for the program to take the run. If the
 * page lost focus meanwhile (the browser asked to open the program), or this
 * browser saw the program take a run before, it downloads nothing by itself
 * and its wait is over after `WAIT_OVER_AFTER_MS`. Otherwise it downloads the
 * program, once per page, and its wait is over then. A download by the
 * download card counts as that one download.
 */
export function useConnectClick(params: {
  key: string;
  clientId: string;
  platform: "macos" | "linux" | "windows";
  choices: {
    gateway?: string;
    plugins?: string[];
    exclude?: ConnectSetupPart[];
  };
  target: ProgramTarget;
  /** The Macs the deployment serves the app for: a Mac downloads the app. */
  appTargets: readonly AppTarget[];
  /** The person downloaded the program with the download card already. */
  downloadedByCard: boolean;
  /** The program took the run: the page shows its status. */
  onTaken: () => void;
  /** The page downloaded the program by itself, with this run. */
  onDownloaded?: (run: string) => void;
}) {
  const { key } = params;
  const latest = useRef(params);
  latest.current = params;
  const queryClient = useQueryClient();
  const startRun = useStartConnectRun();
  const [click, setClick] = useState<ConnectClick | null>(null);
  const current = click?.key === key ? click : null;
  const runQuery = useConnectRun(current?.runId ?? null);
  const run = current ? runQuery.data : undefined;
  // What the wait of the click stops when another click or the page ends it.
  const stops = useRef<Array<() => void>>([]);
  const downloadedOnce = useRef(false);
  const stopWaiting = () => {
    for (const stop of stops.current.splice(0)) stop();
  };
  useEffect(() => stopWaiting, []);

  const update = (runId: string, change: Partial<ConnectClick>) =>
    setClick((now) => (now?.runId === runId ? { ...now, ...change } : now));
  const stillWaiting = (runId: string) => {
    const known = queryClient.getQueryData<ConnectRun | null>(
      connectRunQueryKey(runId),
    );
    return !known || known.state === "waiting" || known.state === "expired";
  };

  const taken =
    !!run && run.state !== "waiting" && run.state !== "expired" && !!current;
  // Once per run the program takes.
  useEffect(() => {
    if (!taken) return;
    stopWaiting();
    rememberProgramTookRun();
    latest.current.onTaken();
  }, [taken, current?.runId]);

  const watch = (runId: string) => {
    let lostFocus = false;
    const onBlur = () => {
      lostFocus = true;
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") lostFocus = true;
    };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    const timers: number[] = [];
    const stop = () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
      for (const timer of timers) window.clearTimeout(timer);
    };
    stops.current.push(stop);
    const later = (ms: number, then: () => void) =>
      timers.push(window.setTimeout(then, ms));
    const waitOver = () => {
      if (stillWaiting(runId)) update(runId, { waitOver: true });
    };

    // One download per page: a second one would be saved under another
    // name than the page says.
    if (
      downloadedOnce.current ||
      latest.current.downloadedByCard ||
      programTookRunHere()
    ) {
      later(WAIT_OVER_AFTER_MS, waitOver);
      return;
    }
    later(DOWNLOAD_AFTER_MS, async () => {
      // The browser's own question takes the focus: the program is there.
      if (lostFocus) {
        later(WAIT_OVER_AFTER_MS - DOWNLOAD_AFTER_MS, waitOver);
        return;
      }
      const fresh = await readConnectRun(runId).catch(() => undefined);
      if (fresh && fresh.state !== "waiting") return;
      if (!stops.current.includes(stop)) return;
      const { target, appTargets } = latest.current;
      const file = programDownload({ target, appTargets, run: runId });
      saveFile(file.href, file.fileName);
      downloadedOnce.current = true;
      update(runId, { downloaded: true, waitOver: true });
      latest.current.onDownloaded?.(runId);
    });
  };

  const connect = async () => {
    stopWaiting();
    const { clientId, platform, choices } = latest.current;
    // The button shows only for an app the program sets up.
    if (!isInstallerClientId(clientId)) return;
    let made: { id: string };
    try {
      made = await startRun.mutateAsync({ clientId, platform, ...choices });
    } catch {
      // The toast says why.
      return;
    }
    const link = programLink({
      action: "connect",
      origin: window.location.origin,
      clientId,
      run: made.id,
    });
    openProgramLink(link);
    setClick({
      key,
      runId: made.id,
      downloaded: false,
      waitOver: false,
    });
    watch(made.id);
  };

  return {
    connect,
    starting: startRun.isPending,
    click: current,
    run,
    /** When the page last read the run: the time its status is for. */
    checkedAt: runQuery.dataUpdatedAt,
  };
}

/**
 * The band's one button, at the right of its box like the download of the
 * other apps' setups. It turns while the page waits for the program to take
 * the click's run; the download card above says where a download is.
 */
export function ConnectProgramButton({
  appLabel,
  disabled,
  connectClick,
}: {
  appLabel: string;
  disabled?: boolean;
  connectClick: ReturnType<typeof useConnectClick>;
}) {
  const { connect, starting, click, run } = connectClick;
  const waiting =
    starting ||
    (!!click &&
      !click.waitOver &&
      (run === undefined || run?.state === "waiting"));
  // The command box that the CLI shows in its place has the same height
  // (COMPACT_SCRIPT_BLOCK): the switch moves nothing.
  return (
    <div className="@container mt-2">
      <SetupActionRow compact>
        <Plug aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 text-sm text-muted-foreground">
          {`Connect ${appLabel} for this setup`}
        </span>
        <Button
          disabled={disabled || starting}
          aria-busy={waiting || undefined}
          onClick={() => void connect()}
        >
          {waiting ? (
            <Loader2 aria-hidden className="motion-safe:animate-spin" />
          ) : (
            <Plug aria-hidden />
          )}
          <span>Connect</span>
        </Button>
      </SetupActionRow>
    </div>
  );
}

/**
 * The run's live status under the band: the approval in the tab the program
 * opens, the setup on this computer with its parts as the program reports
 * them, and the sign-in to the MCP gateway.
 */
export function RunStatusCard({
  run,
  checkedAt,
  appLabel,
  signInExpected,
  onClose,
}: {
  /** Null: the server no longer knows the run. */
  run: ConnectRun | null;
  checkedAt: number;
  appLabel: string;
  signInExpected: boolean;
  onClose: () => void;
}) {
  const now = checkedAt || Date.now();
  const shown: RunView = run ?? { state: "expired" };
  const outcome = runOutcome(shown, now);
  const steps = runSteps({ run: shown, appLabel, signInExpected, now });
  const { title, text } = RUN_WORDS[outcome]({
    app: appLabel,
    signInHowTo: shown.plan?.signIn?.howTo ?? null,
  });
  return (
    <section
      aria-label="Connection status"
      className="grid gap-2.5 rounded-2xl border bg-card px-[18px] py-3.5 shadow-sm"
    >
      <div className="flex items-center gap-3">
        {outcome === "working" ? (
          <Loader2
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground motion-safe:animate-spin"
          />
        ) : outcome === "signInNeeded" ||
          outcome === "approvedByAnotherAccount" ? (
          <CircleAlert
            aria-hidden
            className="size-4 shrink-0 text-amber-600 dark:text-amber-400"
          />
        ) : (
          <X aria-hidden className="size-4 shrink-0 text-destructive" />
        )}
        <p className="text-sm font-semibold">{title}</p>
        <Button
          variant="outline"
          size="xs"
          className="ml-auto"
          onClick={onClose}
        >
          <X />
          Close
        </Button>
      </div>
      {text && <p className="px-1 text-xs text-muted-foreground">{text}</p>}
      <ol className="grid gap-2 px-1">
        {steps.map((step) => (
          <RunStepRow key={step.id} step={step} />
        ))}
      </ol>
    </section>
  );
}

/**
 * The parts of a setup with their states, as the program reported them, and
 * the sign-in to the MCP gateway: done, or what to do while it is not.
 */
export function RunParts({
  parts,
  signInNeeded,
  signedIn,
  className,
}: {
  parts: RunPart[];
  /** What to do to sign in, shown while the sign-in is not done. */
  signInNeeded?: string | null;
  /** The program reported that the sign-in is done. */
  signedIn?: boolean;
  className?: string;
}) {
  return (
    <ul className={cn("grid gap-1 text-xs", className)}>
      {parts.map((part) => (
        <PartRow
          key={part.part}
          label={part.label}
          status={partStatus(part)}
          attention={part.state === "needs_step"}
          detail={part.detail}
        />
      ))}
      {signInNeeded && (
        <PartRow
          label="MCP gateway"
          status="Sign-in needed"
          attention
          detail={signInNeeded}
        />
      )}
      {signedIn && !signInNeeded && (
        <PartRow label="MCP gateway" status="Signed in" attention={false} />
      )}
    </ul>
  );
}

// ===

function PartRow({
  label,
  status,
  attention,
  detail,
}: {
  label: string;
  status: string;
  attention: boolean;
  detail?: string;
}) {
  return (
    <li className="flex flex-wrap items-baseline gap-x-2">
      <span className="font-medium">{label}</span>
      <span
        className={cn(
          "text-muted-foreground",
          attention && "text-amber-700 dark:text-amber-400",
        )}
      >
        {status}
      </span>
      {detail && <span className="text-muted-foreground">{detail}</span>}
    </li>
  );
}

function RunStepRow({ step }: { step: RunStep }) {
  return (
    <li className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-start gap-x-2.5">
      <StepMark state={step.state} />
      <span
        className={cn(
          "text-sm",
          step.state === "next" && "text-muted-foreground",
        )}
      >
        {step.label}
      </span>
      <span
        className={cn(
          "pt-0.5 text-xs text-muted-foreground",
          step.state === "attention" && "text-amber-700 dark:text-amber-400",
          step.state === "failed" && "text-destructive",
        )}
      >
        {step.status ?? ""}
      </span>
      {step.parts && step.parts.length > 0 && (
        <RunParts parts={step.parts} className="col-span-2 col-start-2 mt-1" />
      )}
    </li>
  );
}

function StepMark({ state }: { state: RunStep["state"] }) {
  const ring = "grid size-5 place-items-center rounded-full [&_svg]:size-3";
  switch (state) {
    case "done":
      return (
        <span aria-hidden className={cn(ring, "bg-emerald-600 text-white")}>
          <Check strokeWidth={2.5} />
        </span>
      );
    case "working":
      return (
        <span aria-hidden className={cn(ring, "text-muted-foreground")}>
          <Loader2 className="size-4! motion-safe:animate-spin" />
        </span>
      );
    case "attention":
      return (
        <span
          aria-hidden
          className={cn(ring, "text-amber-600 dark:text-amber-400")}
        >
          <CircleAlert className="size-4!" />
        </span>
      );
    case "failed":
      return (
        <span
          aria-hidden
          className={cn(ring, "bg-destructive text-destructive-foreground")}
        >
          <X strokeWidth={2.5} />
        </span>
      );
    default:
      return (
        <span
          aria-hidden
          className={cn(ring, "border border-muted-foreground/40")}
        />
      );
  }
}

const RUN_WORDS: Record<
  ReturnType<typeof runOutcome>,
  (params: {
    app: string;
    /** The app's own way to sign in, from the plan of its setup. */
    signInHowTo: string | null;
  }) => { title: string; text: string | null }
> = {
  working: ({ app }) => ({ title: `Connecting ${app}`, text: null }),
  connected: ({ app }) => ({ title: `${app} is connected`, text: null }),
  signInNeeded: ({ app, signInHowTo }) => ({
    title: "Sign-in needed",
    text: signInHowTo
      ? `${app} is set up. To use its tools, sign in to the MCP gateway: ${signInHowTo}`
      : `${app} is set up. To use its tools, sign in to the MCP gateway in ${app}.`,
  }),
  declined: () => ({
    title: "Not approved",
    text: "Nothing changed on this computer. Press Connect to start again.",
  }),
  approvedByAnotherAccount: ({ app }) => ({
    title: "Approved by another account",
    text: `${app} on this computer connects to that account, not to yours. To connect it to yours, press Connect again.`,
  }),
  expired: () => ({
    title: "Connecting timed out",
    text: "Nothing changed on this computer. Press Connect to start again.",
  }),
  // A setup can stop after some of its parts: the parts say which.
  failed: () => ({
    title: "Setup failed",
    text: "Press Connect to try again.",
  }),
};
