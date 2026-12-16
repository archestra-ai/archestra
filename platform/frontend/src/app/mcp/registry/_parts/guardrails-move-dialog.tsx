"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { AlertTriangle, ExternalLink, LoaderCircle } from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";
import { PolicyDocument } from "@/components/chat/openappa-policy-change";
import { ProgressRow } from "@/components/progress-row";
import { StandardFormDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import {
  RadioGroup,
  RadioGroupItem,
  radioCardClass,
} from "@/components/ui/radio-group";
import {
  useServerRulesMovePreview,
  useServerRulesMoveProgress,
} from "@/lib/openappa-github-sync.query";
import { cn } from "@/lib/utils/tailwind";

/** Which rules a moved server follows where the policy already had some for its name. */
export type GuardrailsMoveChoice = "replace" | "keep";

/** What a move does with a server's Guardrails rules, as read before it. */
export type GuardrailsMovePreview =
  archestraApiTypes.GetOpenappaServerRulesMovePreviewResponses["200"];
type Preview = GuardrailsMovePreview;
type MovedDocument = NonNullable<Preview["documents"]>[number];
type Carried = NonNullable<
  archestraApiTypes.UpdateInternalMcpCatalogItemResponses["200"]["guardrailsRules"]
>;

/** Where the move stands, as the form that makes it knows. */
export type GuardrailsMoveRun =
  | { state: "idle" }
  | { state: "moving" }
  /** The server moved; `carried` says what became of its rules, if it had any. */
  | { state: "moved"; carried: Carried | null }
  | { state: "failed"; reason: string };

/**
 * Shown before an MCP server moves to another environment, takes a new name
 * its Guardrails rules follow, is cloned with them, or is deleted and has
 * them deleted: what the change does with its rules, file by file, or
 * that it has none to take. Where the policy a move goes to
 * already has rules for its name, it asks which ones the server follows
 * there; nothing is chosen for the user, and Cancel leaves the server as it
 * is. With Git sync, it then follows the pull request that carries the rules
 * until Git sync has applied it.
 */
export function GuardrailsMoveDialog({
  open,
  catalogId,
  server,
  environmentId,
  to,
  renamed,
  rename = false,
  clone,
  deleting,
  checked,
  checking = false,
  next,
  run,
  onCancel,
  onConfirm,
  onDone,
}: {
  open: boolean;
  catalogId: string;
  /** The server's name. */
  server: string;
  /** The environment it goes to, or stays in; null for the built-in one. */
  environmentId: string | null;
  /** That environment's name. */
  to: string;
  /** The name it takes, when the save renames it too. */
  renamed?: string;
  /** The save renames the server and leaves it where it is. */
  rename?: boolean;
  /**
   * A clone of the server is made, named `renamed`, in `environmentId`;
   * `id` is the clone's once it is made, for its pull request.
   */
  clone?: { id: string | null };
  /**
   * The server is deleted, and its own rules with it; `details` says
   * what else goes with it.
   */
  deleting?: { details?: ReactNode };
  /** What the form read before it opened the dialog, or since: not read again. */
  checked?: Preview;
  /**
   * The form is still reading it: the dialog opens at once and waits for
   * `checked`, without reading it itself.
   */
  checking?: boolean;
  /**
   * The move asked for with the rename, made once the rename's rules have
   * followed the new name: the dialog offers it in place of Done.
   */
  next?: { to: string; onNext: () => void };
  run: GuardrailsMoveRun;
  onCancel: () => void;
  onConfirm: (choice?: GuardrailsMoveChoice) => void;
  /** Closed once the server has moved or been renamed. */
  onDone: () => void;
}) {
  const baseId = useId();
  const [choice, setChoice] = useState<GuardrailsMoveChoice | null>(null);
  const started = run.state !== "idle";
  const preview = useServerRulesMovePreview({
    catalogId,
    environmentId,
    ...(renamed !== undefined ? { name: renamed } : {}),
    ...(clone ? { clone: true } : {}),
    ...(deleting ? { deleting: true } : {}),
    enabled: open && !started && !checked && !checking,
  });
  // What the form asked about: kept while the move runs, when it is read no
  // more, and while the dialog closes, so it does not empty as it fades.
  const [asked, setAsked] = useState<Preview | null>(null);
  // Each opening asks anew: an answer read for an earlier one is not shown.
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setAsked(checked ?? null);
      setChoice(null);
    }
  }
  // What the form read after the dialog opened.
  if (open && wasOpen && !started && checked && checked !== asked)
    setAsked(checked);
  // Its own read counts only where the form left it to read: a cached one
  // would otherwise take the place of what the form read.
  const read =
    preview.isFetching || checked || checking ? undefined : preview.data;
  if (open && wasOpen && !started && read && read !== asked) setAsked(read);
  const found = asked;
  const viaPull = found?.delivery === "pull_request";
  const carries =
    found?.outcome === "moves" ||
    (found?.outcome === "choice" && choice !== null);

  // A pull request an earlier move of this server opened is not this one's.
  const earlier = useRef<number | null | undefined>(undefined);
  const settled =
    run.state === "failed" ||
    (run.state === "moved" &&
      (!run.carried ||
        run.carried.state === "failed" ||
        run.carried.state === "applied"));
  // A clone's pull request is its own, followed once it is made.
  const followedId = clone ? clone.id : catalogId;
  const progress = useServerRulesMoveProgress({
    catalogId: followedId ?? catalogId,
    enabled: open && viaPull && followedId !== null,
    follow: open && viaPull && started && !settled && followedId !== null,
  });
  if (!open) earlier.current = undefined;
  else if (!started && progress.isFetched && earlier.current === undefined)
    earlier.current = progress.data?.pullRequest.number ?? null;
  const live =
    started &&
    progress.data &&
    progress.data.pullRequest.number !== earlier.current
      ? progress.data
      : null;

  const documents: MovedDocument[] =
    found?.outcome === "moves"
      ? (found.documents ?? [])
      : found?.outcome === "choice" && choice
        ? (found.choices?.[choice] ?? [])
        : [];
  const refused = found?.outcome === "refused";
  const target = found?.to ?? to;
  const named: NamedChange | undefined =
    renamed === undefined
      ? undefined
      : clone
        ? { kind: "clone", name: renamed }
        : rename
          ? { kind: "rename", name: renamed }
          : undefined;
  const words = deleting
    ? {
        asking: `Delete ${server}?`,
        running: `Deleting ${server}`,
        refused: `${server} can't be deleted`,
      }
    : changeWords({ server, to: target, named });
  const title = refused
    ? words.refused
    : found?.outcome === "choice" && !started
      ? (found.reason ?? "")
      : started
        ? words.running
        : words.asking;
  const moving = run.state === "moving";
  const finished =
    run.state === "failed" ||
    (run.state === "moved" &&
      (settled ||
        live?.state === "applied" ||
        live?.state === "closed" ||
        !viaPull ||
        !carries));

  // The move goes ahead only once the rename's rules stand under the new name.
  const nextReady =
    next !== undefined &&
    finished &&
    run.state === "moved" &&
    run.carried?.state !== "failed" &&
    live?.state !== "closed";

  return (
    <StandardFormDialog
      open={open}
      // Closing it any way is Cancel before the move, and Done after it; a
      // move under way is not interrupted.
      onOpenChange={(next) => {
        if (next || moving) return;
        if (started) onDone();
        else onCancel();
      }}
      title={title || words.asking}
      description={
        found?.outcome === "choice" && !started
          ? `Choose which rules ${server} follows in ${target}.`
          : undefined
      }
      size="medium"
      // Once confirmed, only Close, Done or the close button end it: a click
      // beside it or Escape would lose the progress by accident.
      preventCloseOnInteractOutside={started}
      preventCloseOnEscape={started}
      // Room for the close button: the title names two things and wraps.
      headerClassName="pr-10"
      onSubmit={(event) => {
        event.preventDefault();
        if (started || !found || refused) return;
        if (found.outcome === "choice") {
          if (choice) onConfirm(choice);
        } else onConfirm();
      }}
      footer={
        started && next ? (
          <>
            <Button
              type="button"
              variant={nextReady ? "outline" : "default"}
              onClick={onDone}
              disabled={moving}
            >
              Close
            </Button>
            {nextReady ? (
              <Button type="button" onClick={next.onNext}>
                {`Move to ${next.to}`}
              </Button>
            ) : null}
          </>
        ) : started ? (
          <Button type="button" onClick={onDone} disabled={moving}>
            <span>{finished && run.state !== "failed" ? "Done" : "Close"}</span>
          </Button>
        ) : refused ? (
          <Button type="button" variant="outline" onClick={onCancel}>
            Close
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" onClick={onCancel}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant={deleting ? "destructive" : "default"}
              disabled={!found || (found.outcome === "choice" && !choice)}
            >
              {deleting
                ? "Delete"
                : named?.kind === "clone"
                  ? "Clone server"
                  : named?.kind === "rename"
                    ? "Rename server"
                    : "Move server"}
            </Button>
          </>
        )
      }
    >
      <div className="space-y-4">
        {!found && preview.isError ? (
          <InlineNotice variant="error">
            <AlertTriangle aria-hidden />
            <span className="font-medium">
              Could not check its Guardrails rules
            </span>
            <InlineNoticeText className="flex-1">
              {preview.error instanceof Error
                ? preview.error.message
                : "Try again in a moment."}
            </InlineNoticeText>
          </InlineNotice>
        ) : !found ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin" aria-hidden />
            <span>Checking what happens to its Guardrails rules…</span>
          </p>
        ) : started ? (
          <>
            <MoveProgress
              server={server}
              found={found}
              carries={carries}
              keeping={found.outcome === "choice" && choice === "keep"}
              {...(named ? { named } : {})}
              deleting={deleting !== undefined}
              run={run}
              live={live}
            />
            {/* A move that follows the rename waits for this dialog. */}
            {run.state === "moved" && !finished && !next ? (
              <ClosesSafelyHint
                where={
                  deleting ? "on the MCP registry" : "on the server's page"
                }
              />
            ) : null}
          </>
        ) : (
          <>
            {deleting?.details}
            {found.outcome === "refused" ? (
              <p className="text-sm">{found.reason}</p>
            ) : null}
            {deleting && found.outcome === "none" ? (
              <p className="text-sm">
                {`${server} has no Guardrails rules of its own, so the policy does not change.`}
              </p>
            ) : deleting ? null : found.outcome === "none" && named ? (
              <p className="text-sm">
                {named.kind === "clone"
                  ? `${server} has no Guardrails rules of its own to copy.`
                  : "No Guardrails rules change with the new name."}
              </p>
            ) : found.outcome === "none" ? (
              <p className="text-sm">
                {found.rulesStay
                  ? `No Guardrails rules will be moved with the server. The Guardrails rules for ${server} stay in ${found.from} environment.`
                  : `No Guardrails rules will be moved with the server. ${server} has no own Guardrails rules in ${found.from} environment.`}
              </p>
            ) : null}
            {found.outcome === "moves" ? (
              <p className="text-sm">
                {deleting
                  ? `${server}'s own Guardrails rules will be deleted with it. Review below.`
                  : named?.kind === "clone"
                    ? `${server}'s Guardrails rules will be copied to ${named.name}. Review below.`
                    : `The Guardrails rules related to ${server} will change accordingly. Review below.`}
              </p>
            ) : null}
            {next && renamed !== undefined && found.outcome !== "refused" ? (
              <p className="text-sm">
                {`Then ${renamed} moves to ${next.to}. What that move does with its Guardrails rules is shown once the rename is done.`}
              </p>
            ) : null}
            {found.outcome === "choice" ? (
              <RadioGroup
                aria-label={`Rules ${server} follows in ${found.to}`}
                value={choice ?? ""}
                onValueChange={(value) =>
                  setChoice(value === "replace" ? "replace" : "keep")
                }
                className="grid gap-2"
              >
                {choiceOptions(found.to).map((option) => {
                  const id = `${baseId}-${option.value}`;
                  return (
                    <label
                      key={option.value}
                      htmlFor={id}
                      className={cn(
                        radioCardClass(),
                        "flex cursor-pointer items-start gap-2.5 rounded-lg px-3 py-2.5",
                      )}
                    >
                      <RadioGroupItem
                        id={id}
                        value={option.value}
                        aria-labelledby={`${id}-title`}
                        aria-describedby={`${id}-detail`}
                        className="mt-0.5"
                      />
                      <span className="min-w-0 flex-1">
                        <span
                          id={`${id}-title`}
                          className="block text-sm font-medium"
                        >
                          {option.title}
                        </span>
                        <span
                          id={`${id}-detail`}
                          className="mt-0.5 block text-xs text-muted-foreground"
                        >
                          {option.detail}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </RadioGroup>
            ) : null}
            {found.outcome === "choice" && choice ? (
              <p className="text-sm">
                {documents.length === 0
                  ? `Nothing changes in either policy.`
                  : deliverySentence(found.delivery)}
              </p>
            ) : null}
            <MovedDocuments server={server} documents={documents} />
          </>
        )}
      </div>
    </StandardFormDialog>
  );
}

/**
 * Said while the pull request is on its way, once the dialog can be closed:
 * closing it loses nothing, and `where` names the Show progress that opens
 * it again.
 */
export function ClosesSafelyHint({ where }: { where: string }) {
  return (
    <p className="text-sm text-muted-foreground">
      You can close this window. Guardrails keep updating in the background, and{" "}
      <span className="font-medium text-foreground">Show progress</span> {where}{" "}
      opens this again.
    </p>
  );
}

/**
 * The policy texts a move of one server writes, each under what it is and
 * as a diff: an environment's policy, or the server's own rules file beside
 * it. Nothing for a move that writes none.
 */
export function MovedDocuments({
  server,
  documents,
}: {
  /** The server's name. */
  server: string;
  documents: readonly MovedDocument[];
}) {
  if (documents.length === 0) return null;
  return (
    <>
      {documents.some((document) => document.kind === "server_rules") ? (
        <p className="text-sm text-muted-foreground">
          {`Rules set for ${server} through self-service are kept in a file of their own, apart from the environment's policy. Each is listed on its own below.`}
        </p>
      ) : null}
      <div className="space-y-4">
        {documents.map((document) => {
          const label = documentLabel(document, server);
          return (
            <section key={document.path} className="space-y-1.5">
              {label === document.path ? null : (
                <h3 className="text-sm font-medium">{label}</h3>
              )}
              {document.partial ? (
                <p className="text-xs text-muted-foreground">
                  {`Only the rules for ${server} are shown. You don't have access to the rest of this policy.`}
                </p>
              ) : null}
              <PolicyDocument document={document} />
            </section>
          );
        })}
      </div>
    </>
  );
}

/**
 * What one text the move writes is, in the page's words: an environment's
 * policy, or the server's own rules file beside it, which its editors change
 * through self-service.
 */
function documentLabel(document: MovedDocument, server: string): string {
  return document.kind === "server_rules"
    ? `Self-service rules of ${server} in ${document.environment}`
    : document.kind === "manifest"
      ? document.change === "removed"
        ? `Former policy folder of ${document.environment}`
        : document.change === "added"
          ? `New policy folder of ${document.environment}`
          : `Policy folder of ${document.environment}`
      : `Policy of ${document.environment}`;
}

/**
 * A change that gives the server's rules another name: a rename of the
 * server, or a clone of it, by the name it takes.
 */
export type NamedChange = { kind: "rename" | "clone"; name: string };

/** The dialog's title, before, during and when refused, for a move, a rename or a clone. */
function changeWords(params: {
  server: string;
  to: string;
  named: NamedChange | undefined;
}): { asking: string; running: string; refused: string } {
  const { server, to, named } = params;
  if (named?.kind === "clone")
    return {
      asking: `Clone ${server} as ${named.name}?`,
      running: `Cloning ${server} as ${named.name}`,
      refused: `${server} can't be cloned as ${named.name}`,
    };
  if (named)
    return {
      asking: `Rename ${server} to ${named.name}?`,
      running: `Renaming ${server} to ${named.name}`,
      refused: `${server} can't be renamed to ${named.name}`,
    };
  return {
    asking: `Move ${server} to ${to}?`,
    running: `Moving ${server} to ${to}`,
    refused: `${server} can't be moved to ${to}`,
  };
}

/** How the rules get where the server goes, once the move is confirmed. */
function deliverySentence(delivery: Preview["delivery"]): string {
  return delivery === "pull_request"
    ? "A pull request on the policy repository makes these changes. It merges by itself once its checks pass, and Git sync applies it right after."
    : "These changes are saved with the move.";
}

function choiceOptions(to: string): Array<{
  value: GuardrailsMoveChoice;
  title: string;
  detail: string;
}> {
  return [
    {
      value: "replace",
      title: `Overwrite ${to}'s rules`,
      detail:
        "All rules for this MCP will be transferred to the target environment. Overlapping rules will be replaced.",
    },
    {
      value: "keep",
      title: `Keep ${to}'s rules`,
      detail:
        "Only the existing rules in the target environment will be kept for this MCP.",
    },
  ];
}

/** How far the pull request that carries a moved server's rules has come. */
export type GuardrailsMoveProgress = NonNullable<
  archestraApiTypes.GetOpenappaServerRulesMoveProgressResponses["200"]
>;
type Progress = GuardrailsMoveProgress;

/**
 * The move as it goes: the server first, then, with Git sync, the pull
 * request that carries its rules, its checks and merge, and Git sync
 * applying it. What goes wrong shows on the row it stopped at.
 */
export function MoveProgress({
  server,
  found,
  carries,
  keeping,
  named,
  deleting = false,
  run,
  live,
  among = false,
}: {
  server: string;
  /** The name it takes, renamed where it is, or its clone's, rather than moved. */
  named?: NamedChange;
  /** The server is deleted, and its own rules with it. */
  deleting?: boolean;
  found: Pick<Preview, "from" | "to" | "delivery">;
  /** Whether its rules go along. */
  carries: boolean;
  /** One of several servers that move together: one with no rules to take says so with no row. */
  among?: boolean;
  /** Asked to keep the rules the environment it goes to already had. */
  keeping: boolean;
  /** `idle` for one of several that waits for its turn. */
  run: GuardrailsMoveRun;
  live: Progress | null;
}) {
  // One of several servers, before its turn: only that it is to move.
  if (run.state === "idle")
    return (
      <ul className="space-y-2.5">
        <ProgressRow state="waiting">
          <span>{`${server} moves to ${found.to}`}</span>
        </ProgressRow>
      </ul>
    );
  const moved = run.state === "moved";
  const carried = run.state === "moved" ? run.carried : null;
  const pull =
    live?.pullRequest ??
    (carried && carried.state !== "failed" ? carried.pullRequest : null) ??
    null;
  // The answer the move came back with says as much as the last read does.
  const state: Progress["state"] | null =
    carried?.state === "applied"
      ? "applied"
      : (live?.state ?? (pull ? "opened" : null));
  const failure =
    run.state === "failed"
      ? run.reason
      : carried?.state === "failed"
        ? carried.reason
        : null;
  const serverRow =
    run.state === "failed" ? "failed" : moved || pull ? "done" : "running";
  const rules = deleting
    ? `${server}'s Guardrails rules deleted`
    : named?.kind === "clone"
      ? `Guardrails rules copied to ${named.name}`
      : named
        ? "Guardrails rules follow the new name"
        : keeping
          ? `${server}'s own Guardrails rules leave the policy of ${found.from}`
          : `Guardrails rules moved to the policy of ${found.to}`;
  return (
    <div className="space-y-3">
      <ul className="space-y-2.5" aria-live="polite">
        <ProgressRow state={serverRow}>
          <span>
            {deleting
              ? serverRow === "done"
                ? `${server} deleted`
                : serverRow === "failed"
                  ? `${server} was not deleted`
                  : `Deleting ${server}…`
              : named?.kind === "clone"
                ? serverRow === "done"
                  ? `${named.name} added`
                  : serverRow === "failed"
                    ? `${named.name} was not added`
                    : `Adding ${named.name}…`
                : named
                  ? serverRow === "done"
                    ? `${server} renamed to ${named.name}`
                    : serverRow === "failed"
                      ? `${server} keeps its name`
                      : `Renaming ${server} to ${named.name}…`
                  : serverRow === "done"
                    ? `${server} moved to ${found.to}`
                    : serverRow === "failed"
                      ? `${server} stays in ${found.from}`
                      : `Moving ${server} to ${found.to}…`}
          </span>
        </ProgressRow>
        {!carries ? (
          moved && !among ? (
            <ProgressRow state="done">
              <span>
                {deleting
                  ? `${server} had no Guardrails rules of its own, so none were deleted.`
                  : named?.kind === "clone"
                    ? `${server} had no Guardrails rules of its own, so none were copied.`
                    : named
                      ? "It had no Guardrails rules of its own, so none changed."
                      : `It had no Guardrails rules of its own in ${found.from}, so nothing moved with it.`}
              </span>
            </ProgressRow>
          ) : null
        ) : found.delivery === "policy" ? (
          <ProgressRow
            state={
              carried?.state === "failed"
                ? "failed"
                : carried
                  ? "done"
                  : run.state === "failed"
                    ? "waiting"
                    : "running"
            }
          >
            <span>{rules}</span>
          </ProgressRow>
        ) : (
          <>
            <ProgressRow
              state={
                pull
                  ? "done"
                  : failure
                    ? carried?.state === "failed"
                      ? "failed"
                      : "waiting"
                    : serverRow === "done" && moved
                      ? "done"
                      : "running"
              }
            >
              {pull ? (
                <span>
                  Pull request{" "}
                  <a
                    className="inline-flex items-center gap-1 font-medium underline underline-offset-4"
                    href={pull.url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <span>{`#${pull.number}`}</span>
                    <ExternalLink className="size-3" aria-hidden />
                  </a>{" "}
                  opened on the policy repository
                </span>
              ) : (
                <span>Opening the pull request on the policy repository</span>
              )}
            </ProgressRow>
            <ProgressRow
              state={
                state === "merged" || state === "applied"
                  ? "done"
                  : state === "closed"
                    ? "failed"
                    : state === "opened"
                      ? live?.held
                        ? "action"
                        : "running"
                      : "waiting"
              }
            >
              <span>
                {state === "closed"
                  ? deleting
                    ? `The pull request was closed without merging, so ${server}'s Guardrails rules stay in force.`
                    : named
                      ? `The pull request was closed without merging, so ${named.name} has no Guardrails rules of its own.`
                      : `The pull request was closed without merging, so ${server}'s Guardrails rules stay in the policy of ${found.from}.`
                  : state === "merged" || state === "applied"
                    ? "Checks passed and the pull request merged"
                    : live?.held
                      ? `The pull request did not merge by itself: ${live.held}.`
                      : "Waiting for its checks, then it merges by itself"}
              </span>
            </ProgressRow>
            <ProgressRow
              state={
                state === "applied"
                  ? "done"
                  : state === "merged"
                    ? live?.syncError
                      ? "failed"
                      : "running"
                    : "waiting"
              }
            >
              <span>
                {state === "applied"
                  ? rules
                  : live?.syncError
                    ? `Git sync could not apply it: ${live.syncError}`
                    : "Git sync applies it"}
              </span>
            </ProgressRow>
          </>
        )}
      </ul>
      {failure ? (
        <InlineNotice variant="error">
          <AlertTriangle aria-hidden />
          <span className="font-medium">
            {deleting
              ? run.state === "failed"
                ? "The server was not deleted"
                : "Its Guardrails rules were not deleted"
              : named?.kind === "clone"
                ? run.state === "failed"
                  ? "The clone was not added"
                  : `Its Guardrails rules were not copied to ${named.name}`
                : named
                  ? run.state === "failed"
                    ? "The server was not renamed"
                    : "Its Guardrails rules did not follow the new name"
                  : run.state === "failed"
                    ? "The server was not moved"
                    : "Its Guardrails rules did not move with it"}
          </span>
          <InlineNoticeText className="flex-1">{failure}</InlineNoticeText>
        </InlineNotice>
      ) : null}
    </div>
  );
}
