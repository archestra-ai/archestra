"use client";

import type {
  DreamerPullRequestState,
  DreamerSinkId,
} from "@archestra/shared/dreamer";
import {
  CircleAlert,
  CircleCheck,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  Laptop,
  Loader2,
  Undo2,
} from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { useAppName } from "@/lib/hooks/use-app-name";
import { cn } from "@/lib/utils/tailwind";
import {
  type DreamerProposal,
  useApplyDreamerProposal,
  useUndoDreamerProposal,
  waitsForComputer,
} from "./dreamer.query";
import { pullRequestLabel } from "./dreamer.utils";

/**
 * Where a proposal's apply is, and its next action; `row` is a list cell's
 * compact form. A change on a person's computer is theirs alone to apply or
 * undo: others see where it is, with no action.
 */
export function ApplyStatus({
  proposal,
  variant,
}: {
  proposal: Pick<DreamerProposal, "id" | "sink" | "apply" | "fromViewer">;
  variant: "row" | "detail";
}) {
  const applyProposal = useApplyDreamerProposal();
  const undoProposal = useUndoDreamerProposal();
  const view = applyViewOf(proposal);
  const actions: Actions = {
    busy: applyProposal.isPending || undoProposal.isPending,
    applying: applyProposal.isPending,
    apply: () => applyProposal.mutate(proposal.id),
    undo: () => undoProposal.mutate(proposal.id),
    undoing: undoProposal.isPending,
  };
  return variant === "row" ? (
    <RowStatus view={view} actions={actions} />
  ) : (
    <DetailStatus view={view} actions={actions} />
  );
}

// === internal ===

/**
 * `canApply`/`canUndo`: the viewer may act through a Sink that still takes
 * it (it is not labeled bad or superseded, and a change on a person's
 * computer is the viewer's own). `whose`: the computer's person, as the
 * viewer reads them.
 */
type ApplyView =
  | { kind: "none" }
  | { kind: "ready"; sink: DreamerSinkId }
  | { kind: "waiting"; sink: DreamerSinkId; undoing: boolean; whose: Whose }
  | { kind: "unconfirmed"; undoing: boolean; whose: Whose }
  | {
      kind: "on_computer";
      canUndo: boolean;
      undoError: string | null;
      whose: Whose;
    }
  | { kind: "pull_request"; url: string; state: DreamerPullRequestState }
  | {
      kind: "failed";
      sink: DreamerSinkId;
      error: string | null;
      canApply: boolean;
      whose: Whose;
    };

type Whose = "your" | "their";

function applyViewOf({
  sink,
  apply,
  fromViewer,
}: Pick<DreamerProposal, "sink" | "apply" | "fromViewer">): ApplyView {
  const actionable = sink === "archestra_cli" ? fromViewer : sink !== null;
  const whose: Whose = fromViewer ? "your" : "their";
  if (!apply) {
    return sink && actionable ? { kind: "ready", sink } : { kind: "none" };
  }
  switch (apply.state) {
    case "running":
    case "undoing":
      if (
        apply.sink === "archestra_cli" &&
        !waitsForComputer({ sink, apply })
      ) {
        // Its Sink went while it waited (superseded or labeled bad): the
        // computer's report is refused, yet it may have changed the file.
        return {
          kind: "unconfirmed",
          undoing: apply.state === "undoing",
          whose,
        };
      }
      return {
        kind: "waiting",
        sink: apply.sink,
        undoing: apply.state === "undoing",
        whose,
      };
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
  busy: boolean;
  applying: boolean;
  undoing: boolean;
  apply: () => void;
  undo: () => void;
};

function RowStatus({ view, actions }: { view: ApplyView; actions: Actions }) {
  const button = (label: string, onClick: () => void, outline: boolean) => (
    <Button
      size="sm"
      variant={outline ? "outline" : "default"}
      disabled={actions.busy}
      onClick={onClick}
    >
      {!outline && actions.applying ? (
        <Loader2 className="size-4 animate-spin" />
      ) : null}
      <span>{label}</span>
    </Button>
  );
  switch (view.kind) {
    case "none":
      return null;
    case "ready":
      return button("Apply", actions.apply, false);
    case "waiting":
      return (
        <span className="text-muted-foreground">
          {view.sink === "archestra_cli"
            ? `Waiting for ${view.whose} computer`
            : "Opening…"}
        </span>
      );
    case "unconfirmed":
      return (
        <span className="text-muted-foreground">
          Unconfirmed on {view.whose} computer
        </span>
      );
    case "on_computer":
      return (
        <>
          <span>On {view.whose} computer</span>
          {view.canUndo ? button("Undo", actions.undo, true) : null}
        </>
      );
    case "pull_request":
      return (
        <>
          <PullRequestLink url={view.url} />
          {view.state === "open" ? null : (
            <span className="text-muted-foreground">
              {view.state === "merged" ? "Merged" : "Closed"}
            </span>
          )}
        </>
      );
    case "failed":
      return (
        <>
          <span className="text-destructive">Failed</span>
          {view.canApply ? button("Try again", actions.apply, true) : null}
        </>
      );
  }
}

function DetailStatus({
  view,
  actions,
}: {
  view: ApplyView;
  actions: Actions;
}) {
  const appName = useAppName();
  const applyButton = (
    sink: DreamerSinkId,
    label: string,
    variant: "default" | "outline",
  ) => (
    <ActionButton
      variant={variant}
      disabled={actions.busy}
      pending={actions.applying}
      icon={sink === "archestra_cli" ? Laptop : GitPullRequest}
      onClick={actions.apply}
    >
      {sink === "pull_request" && actions.applying
        ? "Opening pull request…"
        : label}
    </ActionButton>
  );
  const undoButton = (label: string) => (
    <ActionButton
      variant="outline"
      disabled={actions.busy}
      pending={actions.undoing}
      icon={Undo2}
      onClick={actions.undo}
    >
      {label}
    </ActionButton>
  );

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
          <span>
            {view.sink === "pull_request"
              ? "Opening pull request…"
              : view.undoing
                ? `Undoing. Waiting for the ${appName} tray icon on ${view.whose} computer.`
                : `Waiting for the ${appName} tray icon on ${view.whose} computer.`}
          </span>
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
    case "pull_request":
      return (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <PullRequestState state={view.state} />
          <PullRequestLink url={view.url} className="font-medium" />
        </p>
      );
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

function ActionButton({
  variant,
  disabled,
  pending,
  icon: Icon,
  onClick,
  children,
}: {
  variant: "default" | "outline";
  disabled: boolean;
  pending: boolean;
  icon: typeof Laptop;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant={variant}
      disabled={disabled}
      onClick={onClick}
    >
      {pending ? (
        <Loader2 className="size-4 animate-spin" />
      ) : (
        <Icon className="size-4" />
      )}
      <span>{children}</span>
    </Button>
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
} satisfies Record<DreamerPullRequestState, unknown>;

function PullRequestState({ state }: { state: DreamerPullRequestState }) {
  const { Icon, color, label } = PULL_REQUEST_STATES[state];
  return (
    <>
      <Icon className={cn("size-4", color)} />
      <span>Pull request {label}:</span>
    </>
  );
}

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
