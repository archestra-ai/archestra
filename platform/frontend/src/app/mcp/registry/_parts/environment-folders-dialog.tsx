"use client";

import { FolderGit2, LoaderCircle } from "lucide-react";
import { type ReactNode, useState } from "react";
import { ActionNotice } from "@/app/openappa/_parts/action-notice";
import { GitSourceNotice } from "@/components/git/git-source-card";
import { ProgressRow } from "@/components/progress-row";
import {
  StandardDialog,
  StandardFormDialog,
} from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { useFeature } from "@/lib/config/config.query";
import {
  type EnvironmentFoldersPreview,
  useAppaGithubSync,
} from "@/lib/openappa-github-sync.query";
import { FolderRows } from "./delete-environment-dialog";
import { ClosesSafelyHint, MovedDocuments } from "./guardrails-move-dialog";

/** Where the save stands, as the environment's form knows it. */
export type EnvironmentFoldersRun =
  | { state: "idle" }
  | { state: "saving" }
  /** Saved; `before`, when the folders were last looked at before it. */
  | { state: "saved"; before: string | null }
  | { state: "failed"; reason: string };

/**
 * Shown before an environment is renamed under Git sync: the pull request
 * its save opens to bring the environments' folders on the policy
 * repository in line, file by file. Once confirmed, it follows that pull
 * request until it merges, and only its own buttons close it. A new
 * environment's save opens it already saving: its folder is the same
 * starter files for every one, with nothing to review. Deleting one shows
 * its folder removed, file by file, before it is confirmed.
 */
export function EnvironmentFoldersDialog({
  open,
  from,
  name,
  preview,
  deleting,
  run,
  onCancel,
  onConfirm,
  onDone,
}: {
  open: boolean;
  /** The environment's name now, for a rename; absent for a new one. */
  from?: string;
  /** Its name once saved. */
  name: string;
  /** What the save writes there; absent while it is read, the dialog open. */
  preview: EnvironmentFoldersPreview | undefined;
  /**
   * The environment, `name`, is deleted, its folder removed; `details` says
   * what else goes with it.
   */
  deleting?: { details?: ReactNode };
  run: EnvironmentFoldersRun;
  onCancel: () => void;
  onConfirm: () => void;
  /** Closed once the environment is saved, or its save failed. */
  onDone: () => void;
}) {
  const started = run.state !== "idle";
  const saved = run.state === "saved";
  const sync = useAppaGithubSync(
    open && saved ? { refetchInterval: 2500 } : undefined,
  );
  const folders = sync.data?.environmentFolders;
  // Looked at since the save: only then do the folders say what it left.
  const looked =
    saved && folders !== undefined && folders.checkedAt !== run.before;
  const finished =
    run.state === "failed" ||
    (run.state === "saved" && preview?.outcome === "none") ||
    (looked && folders !== undefined && folders.state !== "pull_open");
  const renaming = from !== undefined && from !== name;
  const title = deleting
    ? started
      ? `Deleting ${name}`
      : `Delete ${name}?`
    : started
      ? renaming
        ? `Renaming ${from} to ${name}`
        : `Creating ${name}`
      : renaming
        ? `Rename ${from} to ${name}?`
        : `Create ${name}?`;
  const autoMerge = folders?.autoMerge ?? true;
  // A save that leaves the folders as they are opens no pull request; a
  // new environment's, saved at once without a preview, opens one.
  const writes = preview ? preview.outcome === "moves" : started;

  return (
    <StandardFormDialog
      open={open}
      onOpenChange={(next) => {
        if (next || run.state === "saving") return;
        if (started) onDone();
        else onCancel();
      }}
      title={title}
      size="medium"
      // Once confirmed, only its own buttons end it: a click beside it or
      // Escape would lose the progress by accident.
      preventCloseOnInteractOutside={started}
      preventCloseOnEscape={started}
      headerClassName="pr-10"
      onSubmit={(event) => {
        event.preventDefault();
        if (!started && preview) onConfirm();
      }}
      footer={
        started ? (
          <Button
            type="button"
            onClick={onDone}
            disabled={run.state === "saving"}
          >
            {finished && run.state !== "failed" ? "Done" : "Close"}
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" onClick={onCancel}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant={deleting ? "destructive" : "default"}
              disabled={!preview}
            >
              {deleting
                ? "Delete environment"
                : renaming
                  ? "Rename environment"
                  : "Create environment"}
            </Button>
          </>
        )
      }
    >
      <div className="space-y-4">
        {started ? (
          <ul className="space-y-2.5" aria-live="polite">
            <ProgressRow
              state={
                run.state === "failed"
                  ? "failed"
                  : run.state === "saving"
                    ? "running"
                    : "done"
              }
            >
              <span>
                {deleting
                  ? run.state === "failed"
                    ? `${name} was not deleted: ${run.reason}`
                    : run.state === "saving"
                      ? `Deleting ${name}…`
                      : `${name} deleted`
                  : run.state === "failed"
                    ? renaming
                      ? `${from} keeps its name: ${run.reason}`
                      : `${name} was not created: ${run.reason}`
                    : run.state === "saving"
                      ? renaming
                        ? `Renaming ${from} to ${name}…`
                        : `Creating ${name}…`
                      : renaming
                        ? `${from} renamed to ${name}`
                        : `${name} created`}
              </span>
            </ProgressRow>
            {!writes ? null : saved ? (
              <FolderRows folders={looked ? (folders ?? null) : null} />
            ) : run.state === "saving" ? (
              <ProgressRow state="waiting">
                <span>Opening the pull request on the policy repository</span>
              </ProgressRow>
            ) : null}
          </ul>
        ) : null}
        {started && writes && saved && !finished ? (
          <ClosesSafelyHint what="Environment guardrails" />
        ) : null}
        {started ? null : (
          <>
            {deleting?.details}
            <FoldersAsked
              preview={preview}
              writes={writes}
              name={name}
              intro={
                deleting
                  ? `${name}'s folder on the policy repository goes with it. Deleting it opens a pull request that removes the folder.`
                  : "Each environment has a folder on the policy repository. Saving opens a pull request that brings the folders in line."
              }
              autoMerge={autoMerge}
            />
          </>
        )}
      </div>
    </StandardFormDialog>
  );
}

/** What the save writes on the policy repository, as it is asked about. */
function FoldersAsked({
  preview,
  writes,
  name,
  intro,
  autoMerge,
}: {
  preview: EnvironmentFoldersPreview | undefined;
  writes: boolean;
  name: string;
  intro: string;
  autoMerge: boolean;
}) {
  return !preview ? (
    <p className="flex items-center gap-2 text-sm text-muted-foreground">
      <LoaderCircle className="size-4 animate-spin" aria-hidden />
      <span>Checking what the save changes on the policy repository…</span>
    </p>
  ) : !writes ? (
    <p className="text-sm">
      The environments' folders on the policy repository stay as they are.
    </p>
  ) : (
    <>
      <p className="text-sm">
        {`${intro} ${
          autoMerge
            ? "It merges by itself once its checks pass."
            : "It waits for someone to review and merge it."
        }`}
      </p>
      {preview.changes.length > 0 ? (
        <ul className="list-disc space-y-1 pl-5 text-sm">
          {preview.changes.map((change) => (
            <li key={change}>{change}</li>
          ))}
        </ul>
      ) : null}
      <MovedDocuments server={name} documents={preview.documents} />
    </>
  );
}

/**
 * Whether the pull request that brings the environments' folders in line is
 * open: what {@link EnvironmentFoldersProgress} says, for a page that shows
 * it beside other notices.
 */
export function useEnvironmentFoldersPending(): boolean {
  const guardrails = useFeature("openappaEnabled") === true;
  const folders = useAppaGithubSync({ enabled: guardrails }).data
    ?.environmentFolders;
  return guardrails && folders?.state === "pull_open" && !!folders.pull;
}

/**
 * While the pull request that brings the environments' folders in line is
 * open, says so, with its progress: above the environments, on the Git sync
 * settings and on the Guardrails pages. Closing the dialog that saved an
 * environment early does not lose it.
 */
export function EnvironmentFoldersProgress({
  inCard = false,
}: {
  /** Inside the Git sync settings card, lined up with its text. */
  inCard?: boolean;
} = {}) {
  const guardrails = useFeature("openappaEnabled") === true;
  const [open, setOpen] = useState(false);
  const sync = useAppaGithubSync({
    enabled: guardrails,
    refetchInterval: open ? 2500 : 10000,
  });
  const folders = guardrails ? sync.data?.environmentFolders : undefined;
  const pending = folders?.state === "pull_open" && !!folders.pull;
  if (!folders || (!pending && !open)) return null;
  const notice =
    pending && folders.pull ? (
      <ActionNotice
        icon={<FolderGit2 aria-hidden />}
        title="Environments' guardrails are updating"
        text={
          folders.mergeHeld
            ? `Pull request #${folders.pull.number} did not merge by itself: ${folders.mergeHeld}.`
            : folders.autoMerge
              ? `Pull request #${folders.pull.number} on the policy repository merges by itself once its checks pass.`
              : `Pull request #${folders.pull.number} on the policy repository waits for someone to review and merge it.`
        }
        action={{ label: "Show progress", onClick: () => setOpen(true) }}
      />
    ) : null;
  return (
    <>
      {notice && inCard ? <GitSourceNotice>{notice}</GitSourceNotice> : notice}
      <StandardDialog
        open={open}
        onOpenChange={setOpen}
        title="Environments' folders on the policy repository"
        size="medium"
        headerClassName="pr-10"
        footer={
          <Button type="button" onClick={() => setOpen(false)}>
            {pending ? "Close" : "Done"}
          </Button>
        }
      >
        <ul className="space-y-2.5" aria-live="polite">
          <FolderRows folders={folders} />
        </ul>
      </StandardDialog>
    </>
  );
}
