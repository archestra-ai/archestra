"use client";

import { ExternalLink, GitPullRequest } from "lucide-react";
import { useState } from "react";
import { StandardDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { useFeature } from "@/lib/config/config.query";
import { useServerRulesMoveProgress } from "@/lib/openappa-github-sync.query";
import { MoveProgress } from "./guardrails-move-dialog";

/**
 * While the pull request that carries a server's Guardrails rules after a
 * move or a rename is still on its way, says so on the server's pages, with
 * the progress the move dialog showed: closing that dialog early does not
 * lose it.
 */
export function GuardrailsChangeProgress({
  catalogId,
  server,
}: {
  catalogId: string;
  /** The server's name as it is now. */
  server: string;
}) {
  const guardrails = useFeature("openappaEnabled") === true;
  const [open, setOpen] = useState(false);
  const read = useServerRulesMoveProgress({
    catalogId,
    enabled: guardrails,
    follow: false,
  });
  const progress = read.data ?? null;
  const onItsWay =
    progress !== null &&
    (progress.state === "opened" || progress.state === "merged");
  // Followed while it is on its way, and while its rows are open.
  useServerRulesMoveProgress({
    catalogId,
    enabled: guardrails && (onItsWay || open),
    follow: onItsWay || open,
  });
  if (!progress || (!onItsWay && !open)) return null;
  const { pullRequest, change } = progress;
  const rename = change?.kind === "rename";
  const where = rename ? " to its new name" : change ? ` to ${change.to}` : "";
  const sentence =
    progress.state === "merged"
      ? progress.syncError
        ? `Pull request #${pullRequest.number} merged, but Git sync could not apply it: ${progress.syncError}`
        : `Pull request #${pullRequest.number} merged. Git sync applies it next.`
      : progress.held
        ? `Pull request #${pullRequest.number} did not merge by itself: ${progress.held}.`
        : `Pull request #${pullRequest.number} carries ${server}'s Guardrails rules${where}. It merges by itself once its checks pass.`;

  return (
    <>
      {onItsWay ? (
        <InlineNotice variant="info" className="gap-y-2">
          <GitPullRequest aria-hidden />
          <span className="font-medium">Guardrails rules are on their way</span>
          <InlineNoticeText className="w-full">{sentence}</InlineNoticeText>
          {change ? (
            <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
              Show progress
            </Button>
          ) : (
            <Button size="sm" variant="outline" asChild>
              <a href={pullRequest.url} target="_blank" rel="noreferrer">
                <span>Open pull request</span>
                <ExternalLink aria-hidden />
              </a>
            </Button>
          )}
        </InlineNotice>
      ) : null}
      {change ? (
        <StandardDialog
          open={open}
          onOpenChange={setOpen}
          title={
            rename
              ? `Renaming ${change.from} to ${change.to}`
              : `Moving ${server} to ${change.to}`
          }
          size="medium"
          headerClassName="pr-10"
          footer={
            <Button type="button" onClick={() => setOpen(false)}>
              {onItsWay ? "Close" : "Done"}
            </Button>
          }
        >
          <MoveProgress
            server={rename ? change.from : server}
            found={{
              from: change.from,
              to: change.to,
              delivery: "pull_request",
            }}
            carries
            keeping={false}
            {...(rename ? { renamed: change.to } : {})}
            run={{ state: "moved", carried: null }}
            live={progress}
          />
        </StandardDialog>
      ) : null}
    </>
  );
}
