"use client";

import type { DreamerSinkId } from "@archestra/shared/dreamer";
import {
  CircleAlert,
  CircleCheck,
  ExternalLink,
  GitPullRequest,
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
} from "./dreamer.query";
import { pullRequestLabel } from "./dreamer.utils";

/**
 * Where a proposal's apply is, with what can be done next: apply it (a
 * personal change on the person's computer, a shared one as a pull request),
 * wait, undo a change on the computer, open the pull request, or try a
 * failed apply again. `row` is the compact form of a list's cell; `detail`
 * is the proposal page's, which says more.
 */
export function ApplyStatus({
  proposal,
  variant,
}: {
  proposal: DreamerProposal;
  variant: "row" | "detail";
}) {
  const applyProposal = useApplyDreamerProposal();
  const undoProposal = useUndoDreamerProposal();
  const appName = useAppName();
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
    <DetailStatus view={view} actions={actions} appName={appName} />
  );
}

// === internal ===

/**
 * A proposal's apply as the UI shows it. `canApply`/`canUndo`: a Sink still
 * takes it (none does once it is labeled bad or a newer proposal supersedes
 * it), so only an apply made before is shown.
 */
type ApplyView =
  | { kind: "none" }
  | { kind: "ready"; sink: DreamerSinkId }
  | { kind: "waiting"; sink: DreamerSinkId; undoing: boolean }
  | { kind: "on_computer"; canUndo: boolean; undoError: string | null }
  | { kind: "pr_opened"; url: string | null }
  | {
      kind: "failed";
      sink: DreamerSinkId;
      error: string | null;
      canApply: boolean;
    };

function applyViewOf({ sink, apply }: DreamerProposal): ApplyView {
  if (!apply) return sink ? { kind: "ready", sink } : { kind: "none" };
  switch (apply.state) {
    case "running":
    case "undoing":
      return {
        kind: "waiting",
        sink: apply.sink,
        undoing: apply.state === "undoing",
      };
    case "failed":
      return {
        kind: "failed",
        sink: apply.sink,
        error: apply.error,
        canApply: sink !== null,
      };
    case "done":
      return apply.sink === "archestra_cli"
        ? {
            kind: "on_computer",
            canUndo: sink !== null,
            undoError: apply.error,
          }
        : { kind: "pr_opened", url: apply.url };
  }
}

type Actions = {
  busy: boolean;
  applying: boolean;
  undoing: boolean;
  apply: () => void;
  undo: () => void;
};

/** A list's cell: a word for where the apply is, and its one button. */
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
            ? "Waiting for your computer"
            : "Opening…"}
        </span>
      );
    case "on_computer":
      return (
        <>
          <span>On your computer</span>
          {view.canUndo ? button("Undo", actions.undo, true) : null}
        </>
      );
    case "pr_opened":
      return view.url ? (
        <PullRequestLink url={view.url} />
      ) : (
        <span className="text-destructive">Failed</span>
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

/**
 * The proposal page's: a shared change opens its pull request, then links
 * it. A personal change asks the `archestra` tray icon on the person's
 * computer to write it there; while it waits, the page checks again every
 * few seconds. An applied change can be undone there, and then applied
 * again. A failure says why, with a button to try again.
 */
function DetailStatus({
  view,
  actions,
  appName,
}: {
  view: ApplyView;
  actions: Actions;
  appName: string;
}) {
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
                ? `Undoing. Waiting for the ${appName} tray icon on your computer.`
                : `Waiting for the ${appName} tray icon on your computer.`}
          </span>
        </p>
      );
    case "on_computer":
      return view.undoError && view.canUndo ? (
        <InlineNotice variant="error" action={undoButton("Try again")}>
          <CircleAlert />
          <span className="font-medium">
            Applied on your computer, but couldn't undo it
          </span>
          <InlineNoticeText>{view.undoError}</InlineNoticeText>
        </InlineNotice>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <p className="flex items-center gap-2 text-sm">
            <CircleCheck className="size-4 text-green-600" />
            <span>Applied on your computer.</span>
          </p>
          {view.canUndo ? undoButton("Undo") : null}
        </div>
      );
    case "pr_opened":
      return (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <GitPullRequest className="size-4 text-green-600" />
          <span>Pull request opened:</span>
          {view.url ? (
            <PullRequestLink url={view.url} className="font-medium" />
          ) : null}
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
              ? "Couldn't apply it on your computer"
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
