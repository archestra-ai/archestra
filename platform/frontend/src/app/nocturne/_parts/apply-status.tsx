"use client";

import type {
  NocturnePullRequestState,
  NocturneSinkId,
} from "@archestra/shared/nocturne";
import {
  CircleAlert,
  CircleCheck,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  Laptop,
  Loader2,
  type LucideIcon,
  Undo2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { useLocalMode } from "@/lib/local-mode.context";
import { cn } from "@/lib/utils/tailwind";
import {
  type NocturneProposal,
  useApplyNocturneProposal,
  useUndoNocturneProposal,
  waitsForComputer,
} from "./nocturne.query";
import { pullRequestLabel } from "./nocturne.utils";

/**
 * Where a proposal's apply is, and its next action. A change on a person's
 * computer is theirs alone to apply or undo: others see where it is, with no
 * action.
 */
export function ApplyStatus({
  proposal,
}: {
  proposal: Pick<NocturneProposal, "id" | "sink" | "apply" | "fromViewer">;
}) {
  const applyProposal = useApplyNocturneProposal();
  const undoProposal = useUndoNocturneProposal();
  const local = useLocalMode();
  const view = applyViewOf(local ? localProposal(proposal) : proposal);
  const actions: Actions = {
    applying: applyProposal.isPending,
    apply: () => applyProposal.mutate(proposal.id),
    undo: () => undoProposal.mutate(proposal.id),
    undoing: undoProposal.isPending,
  };
  return <DetailStatus view={view} actions={actions} local={local} />;
}

// === internal ===

/**
 * The local app writes every change on this computer: a personal one to the
 * person's files, a repository's to their checkout of it. It opens no pull
 * request.
 */
function localProposal<
  T extends Pick<NocturneProposal, "sink" | "apply" | "fromViewer">,
>(proposal: T): T {
  return {
    ...proposal,
    sink: proposal.sink === "archestra_cli" ? proposal.sink : null,
    apply: proposal.apply?.sink === "archestra_cli" ? proposal.apply : null,
  };
}

/**
 * `canApply`/`canUndo`: the viewer may act through a Sink that still takes
 * it (it is not labeled bad or superseded, and a change on a person's
 * computer is the viewer's own). `whose`: the computer's person, as the
 * viewer reads them.
 */
type ApplyView =
  | { kind: "none" }
  | { kind: "ready"; sink: NocturneSinkId }
  | { kind: "waiting"; sink: NocturneSinkId; undoing: boolean; whose: Whose }
  | { kind: "unconfirmed"; undoing: boolean; whose: Whose }
  | {
      kind: "on_computer";
      canUndo: boolean;
      undoError: string | null;
      whose: Whose;
    }
  | { kind: "pull_request"; url: string; state: NocturnePullRequestState }
  | {
      kind: "failed";
      sink: NocturneSinkId;
      error: string | null;
      canApply: boolean;
      whose: Whose;
    };

type Whose = "your" | "their";

function applyViewOf({
  sink,
  apply,
  fromViewer,
}: Pick<NocturneProposal, "sink" | "apply" | "fromViewer">): ApplyView {
  const actionable = sink === "archestra_cli" ? fromViewer : sink !== null;
  const whose: Whose = fromViewer ? "your" : "their";
  if (!apply) {
    return sink && actionable ? { kind: "ready", sink } : { kind: "none" };
  }
  switch (apply.state) {
    case "running":
    case "undoing": {
      const undoing = apply.state === "undoing";
      // Its Sink went while it waited (superseded or labeled bad): the
      // computer's report is refused, yet it may have changed the file.
      return apply.sink === "archestra_cli" &&
        !waitsForComputer({ sink, apply })
        ? { kind: "unconfirmed", undoing, whose }
        : { kind: "waiting", sink: apply.sink, undoing, whose };
    }
    case "failed":
      return {
        kind: "failed",
        sink: apply.sink,
        error: apply.error,
        canApply: actionable,
        whose,
      };
    case "done":
      return apply.sink === "archestra_cli"
        ? {
            kind: "on_computer",
            canUndo: actionable,
            undoError: apply.error,
            whose,
          }
        : {
            kind: "pull_request",
            url: apply.url,
            state: apply.pullRequestState,
          };
  }
}

type Actions = {
  applying: boolean;
  undoing: boolean;
  apply: () => void;
  undo: () => void;
};

type StatusProps = { view: ApplyView; actions: Actions; local: boolean };

function DetailStatus({ view, actions, local }: StatusProps) {
  const button = (
    Icon: LucideIcon,
    pending: boolean,
    onClick: () => void,
    variant: "default" | "outline",
    label: string,
  ) => (
    <Button
      type="button"
      size="sm"
      variant={variant}
      disabled={actions.applying || actions.undoing}
      onClick={onClick}
    >
      {pending ? (
        <Loader2 className="size-4 animate-spin" />
      ) : (
        <Icon className="size-4" />
      )}
      <span>{label}</span>
    </Button>
  );
  const applyButton = (
    sink: NocturneSinkId,
    label: string,
    variant: "default" | "outline",
  ) =>
    button(
      sink === "archestra_cli" ? Laptop : GitPullRequest,
      actions.applying,
      actions.apply,
      variant,
      sink === "pull_request" && actions.applying
        ? "Opening pull request…"
        : label,
    );
  const undoButton = (label: string) =>
    button(Undo2, actions.undoing, actions.undo, "outline", label);

  switch (view.kind) {
    case "none":
      return null;
    case "ready":
      return (
        <div>
          {applyButton(
            view.sink,
            view.sink === "archestra_cli"
              ? "Apply on my computer"
              : "Open pull request",
            "default",
          )}
        </div>
      );
    case "waiting":
      return (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          {local ? (
            <span>{view.undoing ? "Undoing…" : "Applying…"}</span>
          ) : (
            <WaitingText view={view} />
          )}
        </p>
      );
    case "unconfirmed":
      return (
        <InlineNotice variant="warning">
          <CircleAlert />
          <span className="font-medium">
            {view.undoing ? "Undo" : "Apply"} not confirmed by {view.whose}{" "}
            computer
          </span>
          <InlineNoticeText>
            The proposal changed while it waited, so {view.whose} computer's
            report was refused. Check the file there to see whether it changed.
          </InlineNoticeText>
        </InlineNotice>
      );
    case "on_computer":
      return view.undoError && view.canUndo ? (
        <InlineNotice variant="error" action={undoButton("Try again")}>
          <CircleAlert />
          <span className="font-medium">
            Applied on {view.whose} computer, but couldn't undo it
          </span>
          <InlineNoticeText>{view.undoError}</InlineNoticeText>
        </InlineNotice>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <p className="flex items-center gap-2 text-sm">
            <CircleCheck className="size-4 text-green-600" />
            <span>Applied on {view.whose} computer.</span>
          </p>
          {view.canUndo ? undoButton("Undo") : null}
        </div>
      );
    case "pull_request": {
      const { Icon, color, label } = PULL_REQUEST_STATES[view.state];
      return (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <Icon className={cn("size-4", color)} />
          <span>Pull request {label}:</span>
          <PullRequestLink url={view.url} className="font-medium" />
        </p>
      );
    }
    case "failed":
      return (
        <InlineNotice
          variant="error"
          action={
            view.canApply
              ? applyButton(view.sink, "Try again", "outline")
              : null
          }
        >
          <CircleAlert />
          <span className="font-medium">
            {view.sink === "archestra_cli"
              ? `Couldn't apply it on ${view.whose} computer`
              : "Couldn't open the pull request"}
          </span>
          <InlineNoticeText>{view.error ?? "Unknown error"}</InlineNoticeText>
        </InlineNotice>
      );
  }
}

/** What an apply that waits for the tray icon of a computer waits for. */
function WaitingText({
  view,
}: {
  view: Extract<ApplyView, { kind: "waiting" }>;
}) {
  return (
    <span>
      {view.sink === "pull_request"
        ? "Opening pull request…"
        : view.undoing
          ? // white-label-ok: names the `archestra` program's tray icon, which keeps its name in every deployment
            `Undoing. Waiting for the Archestra tray icon on ${view.whose} computer.`
          : // white-label-ok: names the `archestra` program's tray icon, which keeps its name in every deployment
            `Waiting for the Archestra tray icon on ${view.whose} computer.`}
    </span>
  );
}

const PULL_REQUEST_STATES = {
  open: { Icon: GitPullRequest, color: "text-green-600", label: "opened" },
  merged: { Icon: GitMerge, color: "text-purple-600", label: "merged" },
  closed: {
    Icon: GitPullRequestClosed,
    color: "text-red-600",
    label: "closed",
  },
} satisfies Record<NocturnePullRequestState, unknown>;

function PullRequestLink({
  url,
  className,
}: {
  url: string;
  className?: string;
}) {
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        "inline-flex min-w-0 items-center gap-1 underline-offset-4 hover:underline",
        className,
      )}
    >
      <span className="truncate">{pullRequestLabel(url)}</span>
      <ExternalLink className="size-3.5 shrink-0" />
    </a>
  );
}
