"use client";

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
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { useAppName } from "@/lib/hooks/use-app-name";
import {
  type DreamerApply,
  type DreamerProposal,
  useApplyDreamerProposal,
  useUndoDreamerProposal,
} from "./dreamer.query";
import { pullRequestLabel } from "./dreamer.utils";

/**
 * Under a change a Sink can apply. A shared one: a button that opens its pull
 * request, then the pull request's link and whether it is merged or closed.
 * A failed try shows why, with a button to try again. Without a Sink (none
 * applies it, it is labeled bad, or a newer proposal supersedes it) there is
 * no button, only an apply made before. A personal change to a file in the
 * person's home folder: a button that has the person's computer apply it.
 */
export function ApplyProposal({ proposal }: { proposal: DreamerProposal }) {
  if (
    proposal.sink === "archestra_cli" ||
    proposal.apply?.sink === "archestra_cli"
  ) {
    return <ApplyOnComputer proposal={proposal} />;
  }
  return <OpenPullRequest proposal={proposal} />;
}

/**
 * Under a personal change to a file in the person's home folder: a button
 * that asks the `archestra` tray icon on the person's computer to write it
 * there at once. While it waits, the page checks again every few seconds; then it
 * shows that it was applied, or why it failed, as the program said, with a
 * button to try again. An applied change has a button that has the tray icon
 * undo it; then it can be applied again.
 */
function ApplyOnComputer({ proposal }: { proposal: DreamerProposal }) {
  const applyProposal = useApplyDreamerProposal();
  const undoProposal = useUndoDreamerProposal();
  const appName = useAppName();
  const { apply } = proposal;

  const undoButton = (label: string) => (
    <Button
      type="button"
      size="sm"
      variant="outline"
      disabled={undoProposal.isPending}
      onClick={() => undoProposal.mutate(proposal.id)}
    >
      {undoProposal.isPending ? (
        <Loader2 className="size-4 animate-spin" />
      ) : (
        <Undo2 className="size-4" />
      )}
      <span>{label}</span>
    </Button>
  );

  const applyButton = (label: string, variant: "default" | "outline") => (
    <Button
      type="button"
      size="sm"
      variant={variant}
      disabled={applyProposal.isPending}
      onClick={() => applyProposal.mutate(proposal.id)}
    >
      {applyProposal.isPending ? (
        <Loader2 className="size-4 animate-spin" />
      ) : (
        <Laptop className="size-4" />
      )}
      <span>{label}</span>
    </Button>
  );

  if (apply?.state === "done" && apply.error && proposal.sink) {
    return (
      <InlineNotice variant="error" action={undoButton("Try again")}>
        <CircleAlert />
        <span className="font-medium">
          Applied on your computer, but couldn't undo it
        </span>
        <InlineNoticeText>{apply.error}</InlineNoticeText>
      </InlineNotice>
    );
  }

  if (apply?.state === "done") {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p className="flex items-center gap-2 text-sm">
          <CircleCheck className="size-4 text-green-600" />
          <span>Applied on your computer.</span>
        </p>
        {proposal.sink ? undoButton("Undo") : null}
      </div>
    );
  }

  if (apply?.state === "undoing") {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        <span>
          Undoing. Waiting for the {appName} tray icon on your computer.
        </span>
      </p>
    );
  }

  if (apply?.state === "running") {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        <span>Waiting for the {appName} tray icon on your computer.</span>
      </p>
    );
  }

  if (apply?.state === "failed") {
    return (
      <InlineNotice
        variant="error"
        action={proposal.sink ? applyButton("Try again", "outline") : null}
      >
        <CircleAlert />
        <span className="font-medium">Couldn't apply it on your computer</span>
        <InlineNoticeText>{apply.error ?? "Unknown error"}</InlineNoticeText>
      </InlineNotice>
    );
  }

  if (!proposal.sink) return null;
  return <div>{applyButton("Apply on my computer", "default")}</div>;
}

function OpenPullRequest({ proposal }: { proposal: DreamerProposal }) {
  const applyProposal = useApplyDreamerProposal();
  const { apply } = proposal;
  if (!proposal.sink && !apply) return null;

  const openButton = (label: string, variant: "default" | "outline") => (
    <Button
      type="button"
      size="sm"
      variant={variant}
      disabled={applyProposal.isPending}
      onClick={() => applyProposal.mutate(proposal.id)}
    >
      {applyProposal.isPending ? (
        <Loader2 className="size-4 animate-spin" />
      ) : (
        <GitPullRequest className="size-4" />
      )}
      <span>{applyProposal.isPending ? "Opening pull request…" : label}</span>
    </Button>
  );

  if (!apply) {
    return <div>{openButton("Open pull request", "default")}</div>;
  }

  if (apply.state === "running") {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        <span>Opening pull request…</span>
      </p>
    );
  }

  if (apply.state === "failed") {
    return (
      <InlineNotice
        variant="error"
        action={proposal.sink ? openButton("Try again", "outline") : null}
      >
        <CircleAlert />
        <span className="font-medium">Couldn't open the pull request</span>
        <InlineNoticeText>{apply.error ?? "Unknown error"}</InlineNoticeText>
      </InlineNotice>
    );
  }

  return (
    <p className="flex flex-wrap items-center gap-2 text-sm">
      <PullRequestState state={apply.pullRequestState} />
      {apply.url ? (
        <a
          href={apply.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 font-medium underline-offset-4 hover:underline"
        >
          <span>{pullRequestLabel(apply.url)}</span>
          <ExternalLink className="size-3.5" />
        </a>
      ) : null}
    </p>
  );
}

function PullRequestState({
  state,
}: {
  state: DreamerApply["pullRequestState"];
}) {
  if (state === "merged") {
    return (
      <>
        <GitMerge className="size-4 text-purple-600" />
        <span>Pull request merged:</span>
      </>
    );
  }
  if (state === "closed") {
    return (
      <>
        <GitPullRequestClosed className="size-4 text-red-600" />
        <span>Pull request closed:</span>
      </>
    );
  }
  return (
    <>
      <GitPullRequest className="size-4 text-green-600" />
      <span>Pull request opened:</span>
    </>
  );
}
