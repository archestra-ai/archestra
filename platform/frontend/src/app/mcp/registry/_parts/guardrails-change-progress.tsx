"use client";

import { ExternalLink, GitPullRequest } from "lucide-react";
import { useState } from "react";
import { Button as KitButton } from "@/components/kit/button";
import { Dialog as KitDialog } from "@/components/kit/dialog";
import { Notice } from "@/components/kit/notice";
import { StandardDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { useFeature } from "@/lib/config/config.query";
import {
  useServerRulesDeletions,
  useServerRulesMoveProgress,
} from "@/lib/openappa-github-sync.query";
import { MoveProgress, type NamedChange } from "./guardrails-move-dialog";

/**
 * While the pull request that carries a server's Guardrails rules after a
 * move or a rename, or copies them to it as a clone, is still on its way,
 * says so on the server's pages, with the progress the dialog showed:
 * closing that dialog early does not lose it.
 */
export function GuardrailsChangeProgress({
  catalogId,
  server,
  variant = "default",
}: {
  catalogId: string;
  /** The server's name as it is now. */
  server: string;
  /** `kit` draws the notice and its dialog with the kit, for `/next` pages. */
  variant?: "default" | "kit";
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
  const named: NamedChange | undefined =
    change?.kind === "rename" || change?.kind === "clone"
      ? { kind: change.kind, name: change.to }
      : undefined;
  const where =
    named?.kind === "rename"
      ? " to its new name"
      : change
        ? ` to ${change.to}`
        : "";
  const carries =
    change?.kind === "delete"
      ? `deletes ${server}'s Guardrails rules`
      : named?.kind === "clone"
        ? `copies ${change?.from}'s Guardrails rules to ${server}`
        : `carries ${server}'s Guardrails rules${where}`;
  const sentence =
    progress.state === "merged"
      ? progress.syncError
        ? `Pull request #${pullRequest.number} merged, but Git sync could not apply it: ${progress.syncError}`
        : `Pull request #${pullRequest.number} merged. Git sync applies it next.`
      : progress.held
        ? `Pull request #${pullRequest.number} did not merge by itself: ${progress.held}.`
        : `Pull request #${pullRequest.number} ${carries}. It merges by itself once its checks pass.`;

  const title =
    change?.kind === "delete"
      ? `${server}'s Guardrails rules are being deleted`
      : "Guardrails rules are on their way";
  const dialogTitle = !change
    ? ""
    : change.kind === "delete"
      ? `Deleting ${server}`
      : named?.kind === "clone"
        ? `Cloning ${change.from} as ${change.to}`
        : named
          ? `Renaming ${change.from} to ${change.to}`
          : `Moving ${server} to ${change.to}`;
  const rows = change ? (
    <MoveProgress
      server={named ? change.from : server}
      found={{
        from: change.from,
        to: change.to,
        delivery: "pull_request",
      }}
      carries
      keeping={false}
      {...(named ? { named } : {})}
      deleting={change.kind === "delete"}
      run={{ state: "moved", carried: null }}
      live={progress}
    />
  ) : null;

  if (variant === "kit")
    return (
      <>
        {onItsWay ? (
          <Notice
            tone="info"
            icon={<GitPullRequest aria-hidden />}
            title={title}
            action={
              change ? (
                <KitButton type="button" onClick={() => setOpen(true)}>
                  Show progress
                </KitButton>
              ) : (
                <KitButton asChild>
                  <a href={pullRequest.url} target="_blank" rel="noreferrer">
                    <span>Open pull request</span>
                    <ExternalLink aria-hidden />
                  </a>
                </KitButton>
              )
            }
          >
            {sentence}
          </Notice>
        ) : null}
        {change ? (
          <KitDialog
            open={open}
            onOpenChange={setOpen}
            title={dialogTitle}
            size="lg"
            footer={
              <KitButton
                type="button"
                variant="primary"
                onClick={() => setOpen(false)}
              >
                {onItsWay ? "Close" : "Done"}
              </KitButton>
            }
          >
            {rows}
          </KitDialog>
        ) : null}
      </>
    );

  return (
    <>
      {onItsWay ? (
        <InlineNotice
          variant="info"
          action={
            change ? (
              <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
                Show progress
              </Button>
            ) : (
              <Button size="xs" variant="outline" asChild>
                <a href={pullRequest.url} target="_blank" rel="noreferrer">
                  <span>Open pull request</span>
                  <ExternalLink aria-hidden />
                </a>
              </Button>
            )
          }
        >
          <GitPullRequest aria-hidden />
          <span className="font-medium">{title}</span>
          <InlineNoticeText>{sentence}</InlineNoticeText>
        </InlineNotice>
      ) : null}
      {change ? (
        <StandardDialog
          open={open}
          onOpenChange={setOpen}
          title={dialogTitle}
          size="medium"
          headerClassName="pr-10"
          footer={
            <Button type="button" onClick={() => setOpen(false)}>
              {onItsWay ? "Close" : "Done"}
            </Button>
          }
        >
          {rows}
        </StandardDialog>
      ) : null}
    </>
  );
}

/**
 * On the registry: each pull request that deletes a deleted server's
 * Guardrails rules while it is still on its way, with the progress the
 * dialog that deleted it showed. The server has no page of its own anymore.
 */
export function GuardrailsDeletionsProgress({
  variant = "default",
}: {
  /** `kit` draws the notices and their dialogs with the kit, for `/next` pages. */
  variant?: "default" | "kit";
} = {}) {
  const guardrails = useFeature("openappaEnabled") === true;
  const deletions = useServerRulesDeletions(guardrails).data ?? [];
  if (deletions.length === 0) return null;
  return (
    <div
      className={
        variant === "kit" ? "flex flex-col gap-2 empty:hidden" : "space-y-3"
      }
    >
      {deletions.map(({ catalogId, progress }) => (
        <GuardrailsChangeProgress
          key={catalogId}
          catalogId={catalogId}
          server={progress.change?.from ?? "A deleted server"}
          variant={variant}
        />
      ))}
    </div>
  );
}
