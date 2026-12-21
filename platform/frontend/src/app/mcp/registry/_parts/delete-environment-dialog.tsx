import {
  AlertTriangle,
  AppWindow,
  BookOpen,
  Bot,
  ExternalLink,
  Gauge,
  LoaderCircle,
  Network,
  Server,
  Sparkles,
  TriangleAlert,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import Link from "@/components/link";
import { ProgressRow } from "@/components/progress-row";
import {
  ReassignDialog,
  type ReassignGroup,
} from "@/components/reassign-dialog";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useFeature } from "@/lib/config/config.query";
import {
  type EnvironmentDependent,
  type EnvironmentDependentKind,
  type EnvironmentWithAssignedCount,
  useDeleteEnvironment,
  useEnvironmentDependents,
  useEnvironments,
} from "@/lib/environment.query";
import { useUpdateInternalMcpCatalogItem } from "@/lib/mcp/internal-mcp-catalog.query";
import {
  useAppaGithubSync,
  useEnvironmentFoldersDeletionPreview,
  useServerRulesMovePreviews,
  useServerRulesMoveProgresses,
} from "@/lib/openappa-github-sync.query";
import { useDefaultEnvironment } from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import {
  EnvironmentFoldersDialog,
  type EnvironmentFoldersRun,
} from "./environment-folders-dialog";
import {
  ClosesSafelyHint,
  type GuardrailsMovePreview,
  type GuardrailsMoveProgress,
  type GuardrailsMoveRun,
  MovedDocuments,
  MoveProgress,
} from "./guardrails-move-dialog";

type NetworkPolicy = EnvironmentWithAssignedCount["networkPolicy"];

type Destination = {
  id: string;
  name: string;
  namespace: string | null;
  networkPolicy: NetworkPolicy;
};

/**
 * Confirms deleting an environment. Objects that use it move to the
 * environment the person picks; the notice says what that changes, and the
 * server's pre-check names any object the destination would refuse, so
 * nothing moves unless everything can. With Guardrails, it shows what each
 * MCP server's move does with its rules before it is confirmed, as a move of
 * one server does. Once confirmed it stays open and follows the run step by
 * step: each server's move with the pull request that carries its rules,
 * then the other objects and the environment itself.
 */
export function DeleteEnvironmentDialog({
  target,
  onClose,
  onDeleted,
}: {
  target: EnvironmentWithAssignedCount;
  onClose: () => void;
  /** After the environment is gone, before `onClose` (its page leaves). */
  onDeleted?: () => void;
}) {
  const deleteMutation = useDeleteEnvironment();
  // Set once the environment is deleted: the dialog then shows what follows,
  // and closing it tells the page, which leaves (`onDeleted`).
  const deleted = useRef(false);
  const close = () => {
    if (deleted.current) onDeleted?.();
    onClose();
  };
  const updateCatalog = useUpdateInternalMcpCatalogItem();
  const guardrails = useFeature("openappaEnabled") === true;
  const [destinationId, setDestinationId] = useState("");
  const [run, setRun] = useState<Run | null>(null);
  // An unused environment's deletion, followed in the folders' dialog.
  const [folderRun, setFolderRun] = useState<EnvironmentFoldersRun>({
    state: "idle",
  });
  const started = run !== null || folderRun.state !== "idle";
  // Read no more once the run starts: the environment is on its way out.
  const { data, isPending, isError, isFetching } = useEnvironmentDependents(
    started ? undefined : target.id,
    destinationId || undefined,
  );
  const removed = run?.removal.state === "done";
  // Under Git sync its folder goes too: shown before it is confirmed, and
  // followed once it is.
  const sync = useAppaGithubSync(
    removed || folderRun.state === "saved"
      ? { refetchInterval: 2500 }
      : { enabled: guardrails },
  );
  const syncing = guardrails && !!sync.data?.enabled && !!sync.data.source;
  const folderPreview = useEnvironmentFoldersDeletionPreview({
    environmentId: target.id,
    enabled: syncing && !started,
  });
  const { data: environmentList } = useEnvironments();
  const defaultEnvironment = useDefaultEnvironment();

  const dependents = data?.dependents ?? [];
  const usageLimitCount = data?.usageLimitCount ?? 0;
  const inUse = dependents.length > 0;
  const cannotReassign = dependents.some((item) => !item.canReassign);
  const blocked = destinationId
    ? dependents.filter((item) => item.blockedReason)
    : [];

  // With Guardrails, each MCP server moves in a request of its own, so the
  // dialog can show what became of its rules; the rest move with the delete.
  const servers =
    guardrails && destinationId && !cannotReassign && blocked.length === 0
      ? dependents.flatMap((item) =>
          item.kind === "mcpServer" && item.id
            ? [{ id: item.id, name: item.name }]
            : [],
        )
      : [];
  const previews = useServerRulesMovePreviews({
    catalogIds: run ? [] : servers.map((server) => server.id),
    environmentId: destinationId === "default" ? null : destinationId,
    enabled: !run,
  });
  const checked = previews.every((preview) => !!preview.data);
  const viaPull =
    syncing ||
    (run
      ? run.servers.some((server) => server.found?.delivery === "pull_request")
      : previews.some((preview) => preview.data?.delivery === "pull_request"));
  const progresses = useServerRulesMoveProgresses({
    servers: run
      ? run.servers.map((server) => ({
          catalogId: server.id,
          follow: following(server.run),
        }))
      : servers.map((server) => ({ catalogId: server.id, follow: false })),
    enabled: viaPull,
  });
  const busy =
    run !== null &&
    (run.removal.state === "waiting" || run.removal.state === "running");

  const went = (id: string, next: GuardrailsMoveRun) =>
    setRun(
      (current) =>
        current && {
          ...current,
          servers: current.servers.map((server) =>
            server.id === id ? { ...server, run: next } : server,
          ),
        },
    );
  const removal = (next: Run["removal"], folders?: string | null) =>
    setRun(
      (current) =>
        current && {
          ...current,
          removal: next,
          ...(folders === undefined ? {} : { folders }),
        },
    );
  const start = async () => {
    const to = destination?.name ?? "";
    // A pull request an earlier move of a server opened is not this run's.
    const before = viaPull
      ? await Promise.all(progresses.map((progress) => progress.refetch()))
      : [];
    const list: ServerRun[] = servers.map((server, index) => ({
      ...server,
      found: previews[index]?.data ?? null,
      earlier: before[index]?.data?.pullRequest.number ?? null,
      run: { state: "idle" },
    }));
    setRun({
      to,
      servers: list,
      others: dependents.length - list.length,
      removal: { state: "waiting" },
      folders: null,
    });
    let landing = false;
    for (const server of list) {
      went(server.id, { state: "moving" });
      try {
        const moved = await updateCatalog.mutateAsync({
          id: server.id,
          data: {
            environmentId: destinationId === "default" ? null : destinationId,
          },
          environmentBefore: target.id,
          quietGuardrails: "always",
        });
        const carried = moved?.guardrailsRules ?? null;
        // Rules that could not follow the server are still in this
        // environment's policy: deleting it now would drop them. The server
        // goes back to them, so a delete tried again moves it again.
        if (carried?.state === "failed") {
          const back = await updateCatalog
            .mutateAsync({
              id: server.id,
              data: { environmentId: target.id },
              environmentBefore:
                destinationId === "default" ? null : destinationId,
              quietGuardrails: "always",
            })
            .then(
              () => true,
              () => false,
            );
          went(
            server.id,
            back
              ? {
                  state: "failed",
                  reason: `${carried.reason.replace(/\.?$/, ".")} It was moved back.`,
                }
              : { state: "moved", carried },
          );
          removal({ state: "stopped" });
          return;
        }
        went(server.id, { state: "moved", carried });
        if (carried?.state === "pending") landing = true;
      } catch (error) {
        went(server.id, { state: "failed", reason: reasonOf(error) });
        removal({ state: "stopped" });
        return;
      }
    }
    // Under Git sync, rules a pull request carries are still in this
    // environment's folder until it merges: the folder goes with the
    // environment, so the delete waits for them to land.
    if (landing) {
      setRun((current) => current && { ...current, landing: true });
      return;
    }
    await finish();
  };

  const finish = async () => {
    removal({ state: "running" });
    try {
      await deleteMutation.mutateAsync({
        id: target.id,
        targetEnvironmentId: destinationId,
        quiet: true,
      });
    } catch (error) {
      removal({ state: "failed", reason: reasonOf(error) });
      return;
    }
    deleted.current = true;
    // The folders are looked at a moment after the delete: what the status
    // says now is from before it.
    const known = viaPull ? await sync.refetch() : null;
    removal(
      { state: "done" },
      known?.data?.environmentFolders?.checkedAt ?? null,
    );
  };

  // Where each pull request the delete waits for has come: merged, its
  // rules are in the folder of the environment the server is in now.
  const landings = run?.landing
    ? run.servers.map((server, index) => {
        if (
          server.run.state !== "moved" ||
          server.run.carried?.state !== "pending"
        )
          return "landed";
        const read = progresses[index]?.data;
        const live =
          read && read.pullRequest.number !== server.earlier ? read : null;
        return live?.state === "closed"
          ? "closed"
          : live?.state === "merged" || live?.state === "applied"
            ? "landed"
            : "waiting";
      })
    : [];
  const closed = landings.indexOf("closed");
  const landed =
    landings.length > 0 && landings.every((landing) => landing === "landed");
  const settle = useEffectEvent(() => {
    if (!run?.landing) return;
    setRun((current) => current && { ...current, landing: false });
    if (landed) {
      void finish();
      return;
    }
    // Closed, its rules stay in this environment's folder: the server goes
    // back to them, and the environment stays.
    const server = run.servers[closed];
    if (!server) return;
    void updateCatalog
      .mutateAsync({
        id: server.id,
        data: { environmentId: target.id },
        environmentBefore: destinationId === "default" ? null : destinationId,
        quietGuardrails: "always",
      })
      .then(
        () =>
          went(server.id, {
            state: "failed",
            reason: `The pull request that carries ${server.name}'s Guardrails rules was closed, so they stay in ${target.name}. It was moved back.`,
          }),
        () => {},
      )
      .finally(() => removal({ state: "stopped" }));
  });
  useEffect(() => {
    if (run?.landing && (closed >= 0 || landed)) settle();
  }, [run?.landing, closed, landed]);

  const destinations: Destination[] = [
    {
      id: "default",
      name: defaultEnvironment.name,
      namespace: defaultEnvironment.namespace,
      networkPolicy: defaultEnvironment.networkPolicy as NetworkPolicy,
    },
    ...(environmentList?.environments ?? [])
      // Hide places the caller can deploy nothing to; the server's pre-check
      // names anything else a destination would refuse.
      .filter(
        (environment) =>
          environment.id !== target.id && environment.deployKinds.length > 0,
      )
      .map((environment) => ({
        id: environment.id,
        name: environment.name,
        namespace: environment.namespace,
        networkPolicy: environment.networkPolicy,
      })),
  ];
  const destination = destinations.find((item) => item.id === destinationId);
  const destinationName = destination?.name ?? "the new environment";
  const effectivePolicy = (policy: NetworkPolicy) =>
    policy ?? (defaultEnvironment.networkPolicy as NetworkPolicy);
  const kinds = new Set(dependents.map((item) => item.kind));

  const removes = (
    <p className="text-sm">
      {`This removes the ${target.name} environment${
        usageLimitCount > 0
          ? ` and its ${usageLimitCount === 1 ? "usage limit" : "usage limits"}`
          : ""
      }. This can't be undone.`}
    </p>
  );

  // Nothing to move, under Git sync: what its folder loses is shown before
  // it is deleted, and the pull request that removes it is followed after.
  if (
    folderRun.state !== "idle" ||
    (!inUse && !run && syncing && !isError && !folderPreview.isError)
  ) {
    return (
      <EnvironmentFoldersDialog
        open
        name={target.name}
        preview={
          isPending || isFetching
            ? undefined
            : (folderPreview.data ?? undefined)
        }
        deleting={{ details: removes }}
        run={folderRun}
        onCancel={onClose}
        onConfirm={() => {
          setFolderRun({ state: "saving" });
          deleteMutation.mutate(
            { id: target.id, quiet: true },
            {
              onSuccess: async () => {
                deleted.current = true;
                // The folders are looked at a moment after the delete: what
                // the status says now is from before it.
                const known = await sync.refetch();
                setFolderRun({
                  state: "saved",
                  before: known.data?.environmentFolders?.checkedAt ?? null,
                });
              },
              onError: (error) =>
                setFolderRun({ state: "failed", reason: reasonOf(error) }),
            },
          );
        }}
        onDone={close}
      />
    );
  }

  // Nothing to move: the ordinary confirmation, as everywhere else.
  if (!inUse && !run) {
    return (
      <DeleteConfirmDialog
        open
        onOpenChange={(open) => !open && !deleteMutation.isPending && onClose()}
        title={`Delete ${target.name}?`}
        description={
          isPending
            ? "Checking what uses this environment…"
            : isError
              ? "We couldn't check what uses this environment. Close this dialog and try again."
              : `This removes the ${target.name} environment${
                  usageLimitCount > 0
                    ? ` and its ${usageLimitCount === 1 ? "usage limit" : "usage limits"}`
                    : ""
                }. This can't be undone.`
        }
        isPending={deleteMutation.isPending}
        confirmDisabled={isPending || isError || isFetching}
        onConfirm={() =>
          deleteMutation.mutate(
            { id: target.id },
            {
              onSuccess: () => {
                onDeleted?.();
                onClose();
              },
            },
          )
        }
      />
    );
  }

  return (
    <ReassignDialog
      // A run under way is not interrupted.
      onOpenChange={(open) => !open && !busy && close()}
      progress={
        run
          ? {
              title: removed
                ? `${target.name} deleted`
                : `Deleting ${target.name}`,
              body: (
                <DeletionProgress
                  name={target.name}
                  run={run}
                  live={progresses.map((progress) => progress.data ?? null)}
                  folders={sync.data?.environmentFolders}
                />
              ),
              footer: (
                <Button type="button" onClick={close} disabled={busy}>
                  <span>{removed ? "Done" : "Close"}</span>
                </Button>
              ),
            }
          : undefined
      }
      details={
        servers.length > 0 || folderPreview.data?.outcome === "moves" ? (
          <>
            {servers.length > 0 ? (
              <GuardrailsChanges
                from={target.name}
                servers={servers.map((server, index) => ({
                  name: server.name,
                  found: previews[index]?.data ?? null,
                }))}
                failure={previews.find((preview) => preview.isError)?.error}
              />
            ) : null}
            {folderPreview.data?.outcome === "moves" ? (
              <section className="space-y-2">
                <p className="text-sm">
                  {`${target.name}'s folder on the policy repository goes with it, through a pull request.`}
                </p>
                <MovedDocuments
                  server={target.name}
                  documents={folderPreview.data.documents}
                />
              </section>
            ) : null}
          </>
        ) : null
      }
      title={`Delete ${target.name}`}
      description="Existing objects already use this environment. Choose which environment to move them to before deleting it."
      notice={
        !cannotReassign ? (
          <ImpactNotice
            kinds={kinds}
            destinationName={destinationName}
            picked={!!destination}
            toDefault={destinationId === "default"}
            egress={
              destination
                ? {
                    from: describeEgress(effectivePolicy(target.networkPolicy)),
                    to: describeEgress(
                      effectivePolicy(destination.networkPolicy),
                    ),
                  }
                : null
            }
            namespace={
              destination && destination.namespace !== target.namespace
                ? (destination.namespace ?? "the platform namespace")
                : null
            }
          />
        ) : null
      }
      picker={{
        label: "Move to",
        htmlFor: "delete-environment-target",
        control: (
          <Select
            value={destinationId}
            onValueChange={setDestinationId}
            disabled={cannotReassign}
          >
            <SelectTrigger id="delete-environment-target" className="w-full">
              <SelectValue placeholder="Choose an environment" />
            </SelectTrigger>
            <SelectContent>
              {destinations.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ),
        error: cannotReassign ? (
          <span>
            You need permission to edit every object here before you can move
            them and delete {target.name}.
          </span>
        ) : undefined,
      }}
      blocked={{
        title: (
          <span>
            Can't move to{" "}
            <span className="text-foreground">{destinationName}</span>
          </span>
        ),
        groups: groupDependents(blocked),
      }}
      moving={{
        title: (
          <span>
            Moves to <span className="text-foreground">{destinationName}</span>
          </span>
        ),
        groups: groupDependents(
          dependents.filter((item) => !blocked.includes(item)),
        ),
      }}
      deleted={{
        counts:
          usageLimitCount > 0
            ? [
                {
                  key: "usage-limit",
                  label: usageLimitCount === 1 ? "Usage limit" : "Usage limits",
                  icon: Gauge,
                  count: usageLimitCount,
                },
              ]
            : [],
        note: <span>These belong to {target.name} and go away with it.</span>,
      }}
      confirm={{
        label: "Move and delete",
        disabled:
          isPending ||
          isError ||
          isFetching ||
          cannotReassign ||
          !destinationId ||
          blocked.length > 0 ||
          // What the move does with each server's rules is shown first.
          !checked,
        onConfirm: () => void start(),
      }}
    />
  );
}

// ===================================================================
// Internal helpers
// ===================================================================

/** One MCP server of the run: what its move was read to do, and how it went. */
type ServerRun = {
  id: string;
  name: string;
  found: GuardrailsMovePreview | null;
  /** The pull request an earlier move of it opened, if any. */
  earlier: number | null;
  /** `idle` until its turn. */
  run: GuardrailsMoveRun;
};

/** The run a confirmed delete makes, as the dialog follows it. */
type Run = {
  /** The name of the environment everything moves to. */
  to: string;
  servers: ServerRun[];
  /** How many objects move with the delete itself. */
  others: number;
  /** `stopped`: a server could not move, so nothing after it was tried. */
  removal:
    | { state: "waiting" | "running" | "done" | "stopped" }
    | { state: "failed"; reason: string };
  /** When the repository's folders were last looked at before the delete. */
  folders: string | null;
  /** The delete waits for the pull requests that carry servers' rules to merge. */
  landing?: boolean;
};

export type EnvironmentFolders = NonNullable<
  ReturnType<typeof useAppaGithubSync>["data"]
>["environmentFolders"];

/** Whether a server's pull request is still to be followed. */
function following(run: GuardrailsMoveRun): boolean {
  if (run.state === "moving") return true;
  return (
    run.state === "moved" &&
    !!run.carried &&
    run.carried.state !== "failed" &&
    run.carried.state !== "applied"
  );
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : "Try again in a moment.";
}

/**
 * What moving the environment's MCP servers does with their Guardrails
 * rules, read before the delete is confirmed: each server's policy texts as
 * diffs, or that none has rules to take.
 */
function GuardrailsChanges({
  from,
  servers,
  failure,
}: {
  /** The environment being deleted. */
  from: string;
  servers: ReadonlyArray<{ name: string; found: GuardrailsMovePreview | null }>;
  failure: unknown;
}) {
  if (failure)
    return (
      <InlineNotice variant="error">
        <AlertTriangle aria-hidden />
        <span className="font-medium">
          Could not check the Guardrails rules
        </span>
        <InlineNoticeText>{reasonOf(failure)}</InlineNoticeText>
      </InlineNotice>
    );
  if (servers.some((server) => !server.found))
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <LoaderCircle className="size-4 animate-spin" aria-hidden />
        <span>Checking what happens to the Guardrails rules…</span>
      </p>
    );
  const changed = servers.flatMap((server) =>
    server.found?.outcome === "moves" && server.found.documents?.length
      ? [{ name: server.name, documents: server.found.documents }]
      : [],
  );
  if (changed.length === 0)
    return (
      <p className="text-sm">
        {servers.length === 1
          ? `No Guardrails rules will be moved with the server. ${servers[0].name} has no own Guardrails rules in ${from} environment.`
          : `No Guardrails rules will be moved with the MCP servers. They have no own Guardrails rules in ${from} environment.`}
      </p>
    );
  const named =
    changed.length === 1
      ? changed[0].name
      : changed.length === 2
        ? `${changed[0].name} and ${changed[1].name}`
        : "these MCP servers";
  return (
    <div className="space-y-4">
      <p className="text-sm">
        {`The Guardrails rules related to ${named} will change accordingly. Review below.`}
      </p>
      {changed.map((server, index) => (
        <div
          key={server.name}
          className={cn("space-y-3", index > 0 && "border-t pt-4")}
        >
          {changed.length > 1 ? (
            <p className="font-semibold text-sm">{server.name}</p>
          ) : null}
          <MovedDocuments server={server.name} documents={server.documents} />
        </div>
      ))}
    </div>
  );
}

/**
 * The delete as it goes: each MCP server's move as a move of one shows it,
 * then the other objects and the environment, and, with Git sync, the pull
 * request that removes its folder. What goes wrong shows on the row
 * it stopped at.
 */
function DeletionProgress({
  name,
  run,
  live,
  folders,
}: {
  /** The environment being deleted. */
  name: string;
  run: Run;
  /** Each server's pull request as last read, in the servers' order. */
  live: ReadonlyArray<GuardrailsMoveProgress | null>;
  folders: EnvironmentFolders;
}) {
  const { removal, others, to } = run;
  const objects = `${others} ${run.servers.length > 0 ? "other " : ""}${others === 1 ? "object" : "objects"}`;
  const removed = removal.state === "done";
  // Looked at since the delete: only then do the folders say what it left.
  const looked =
    removed && folders !== undefined && folders.checkedAt !== run.folders;
  return (
    <div className="space-y-3">
      <div className="space-y-2.5">
        {run.servers.map((server, index) => {
          const read = live[index];
          return (
            <MoveProgress
              key={server.id}
              server={server.name}
              found={server.found ?? { from: name, to, delivery: "policy" }}
              carries={server.found?.outcome === "moves"}
              keeping={false}
              among
              run={server.run}
              live={
                read && read.pullRequest.number !== server.earlier ? read : null
              }
            />
          );
        })}
        <ul className="space-y-2.5" aria-live="polite">
          {others > 0 ? (
            <ProgressRow
              state={
                removed
                  ? "done"
                  : removal.state === "running"
                    ? "running"
                    : "waiting"
              }
            >
              <span>
                {removed
                  ? `${objects} moved to ${to}`
                  : removal.state === "running"
                    ? `Moving ${objects} to ${to}…`
                    : `${objects} ${others === 1 ? "moves" : "move"} to ${to}`}
              </span>
            </ProgressRow>
          ) : null}
          <ProgressRow
            state={
              removed
                ? "done"
                : removal.state === "failed"
                  ? "failed"
                  : removal.state === "running"
                    ? "running"
                    : "waiting"
            }
          >
            <span>
              {removed
                ? `${name} deleted`
                : removal.state === "failed" || removal.state === "stopped"
                  ? `${name} was not deleted`
                  : removal.state === "running"
                    ? `Deleting ${name}…`
                    : `${name} is deleted once everything has moved`}
            </span>
          </ProgressRow>
          {removed && folders !== undefined ? (
            <FolderRows folders={looked ? folders : null} />
          ) : null}
        </ul>
      </div>
      {looked && folders.state === "pull_open" ? (
        <ClosesSafelyHint what="Environment guardrails" />
      ) : null}
      {removal.state === "failed" || removal.state === "stopped" ? (
        <p className="text-destructive text-sm">
          <span>
            {`${removal.state === "failed" ? `${removal.reason} ` : ""}Anything already moved stays in its new environment; review what's left and try again.`}
          </span>
        </p>
      ) : null}
    </div>
  );
}

/**
 * What the delete leaves to do on the policy repository: the pull request
 * that removes the environment's folder, its checks and its merge.
 * `folders` is null until they were looked at after the delete.
 */
export function FolderRows({
  folders,
}: {
  folders: EnvironmentFolders | null;
}) {
  // The pull request once seen: merged, the folders say no more of it.
  const [seen, setSeen] = useState<{ number: number; url: string } | null>(
    null,
  );
  const open = folders?.state === "pull_open" ? folders.pull : undefined;
  if (open && open.number !== seen?.number) setSeen(open);
  if (!folders)
    return (
      <ProgressRow state="running">
        <span>Checking its folder on the policy repository…</span>
      </ProgressRow>
    );
  if (folders.state === "unavailable")
    return (
      <ProgressRow state="failed">
        <span>
          {`Its folder on the policy repository could not be checked${folders.detail ? `: ${folders.detail}` : "."}`}
        </span>
      </ProgressRow>
    );
  const pull = open ?? seen;
  if (!pull)
    return (
      <ProgressRow state="done">
        <span>Nothing is left to change on the policy repository</span>
      </ProgressRow>
    );
  return (
    <>
      <ProgressRow state="done">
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
          {open && folders.changes.length > 0 ? (
            <span>{`. ${folders.changes.join(" ")}`}</span>
          ) : null}
        </span>
      </ProgressRow>
      <ProgressRow
        state={
          !open
            ? "done"
            : folders.mergeHeld || !folders.autoMerge
              ? "action"
              : "running"
        }
      >
        <span>
          {!open
            ? // The folders match again: it merged and Git sync applied it.
              "Checks passed and the pull request merged"
            : folders.mergeHeld
              ? `The pull request did not merge by itself: ${folders.mergeHeld}.`
              : folders.autoMerge
                ? "Waiting for its checks, then it merges by itself"
                : "It waits for someone to review and merge it"}
        </span>
      </ProgressRow>
    </>
  );
}

function ImpactNotice({
  kinds,
  destinationName,
  picked,
  toDefault,
  egress,
  namespace,
}: {
  kinds: Set<EnvironmentDependentKind>;
  destinationName: string;
  picked: boolean;
  toDefault: boolean;
  egress: { from: string; to: string } | null;
  namespace: string | null;
}) {
  const d = destinationName;
  const egressChange =
    egress && egress.from !== egress.to
      ? `go from ${egress.from} to ${egress.to} egress`
      : picked
        ? "keep the same egress"
        : `run under ${d}'s egress policy and image rules`;
  const servers = kinds.has("mcpServer");
  const apps = kinds.has("app");
  const lines: { key: string; label: string; text: string }[] = [];
  if (servers || apps)
    lines.push({
      key: "server",
      label:
        servers && apps
          ? "MCP servers and apps"
          : apps
            ? "MCP Apps"
            : "MCP servers",
      text: `${egressChange}${namespace ? ` and redeploy into ${namespace}` : picked ? " and restart" : ". Installed ones restart"}.`,
    });
  if (kinds.has("agent"))
    lines.push({
      key: "agent",
      label: "Agents",
      text: `see ${d}'s tools, skills and knowledge, and their code sandboxes follow its egress policy${egress && egress.from !== egress.to ? ` (${egress.to})` : ""}.`,
    });
  if (kinds.has("mcpGateway"))
    lines.push({
      key: "gateway",
      label: "MCP gateways",
      text: `expose the tools available in ${d}.`,
    });
  if (kinds.has("skill"))
    lines.push({
      key: "skill",
      label: "Skills",
      text: toDefault
        ? `limited to this environment alone become available in every environment, since ${d} can't limit skills.`
        : `become available to agents in ${d} instead.`,
    });
  if (kinds.has("knowledgeConnector"))
    lines.push({
      key: "connector",
      label: "Knowledge connectors",
      text: `sync through ${d}'s network and are searchable by its agents.`,
    });

  return (
    <InlineNotice variant="warning">
      <TriangleAlert />
      <span className="font-medium">
        {picked
          ? `Moving to ${d} changes how these objects run`
          : "Moving changes how these objects run"}
      </span>
      <InlineNoticeText>
        <ul className="mt-1 list-disc space-y-0.5 pl-4">
          {lines.map((line) => (
            <li key={line.key}>
              <span>
                <span className="font-medium">{line.label}</span> {line.text}
              </span>
            </li>
          ))}
        </ul>
      </InlineNoticeText>
    </InlineNotice>
  );
}

function groupDependents(dependents: EnvironmentDependent[]): ReassignGroup[] {
  return KIND_ORDER.flatMap((kind) => {
    const items = dependents.filter((item) => item.kind === kind);
    if (items.length === 0) return [];
    const meta = KINDS[kind];
    return [
      {
        key: kind,
        label: items.length === 1 ? meta.one : meta.many,
        icon: meta.icon,
        items: items.map((item, index) => ({
          id: item.id ?? `hidden-${kind}-${index}`,
          name: item.id ? (
            <Link className="hover:underline" href={meta.href(item.name)}>
              {item.name}
            </Link>
          ) : (
            <span className="text-muted-foreground italic">{item.name}</span>
          ),
          note: item.blockedReason ? (
            <span className="text-destructive">{item.blockedReason}</span>
          ) : undefined,
        })),
      },
    ];
  });
}

function describeEgress(policy: NetworkPolicy): string {
  const mode = policy?.egressMode ?? "unrestricted";
  if (mode === "off") return "Block all";
  if (mode === "unrestricted" || !policy) return "Public internet";
  const rules = policy.allowedDomains.length + policy.allowedCidrs.length;
  const preset =
    policy.domainPreset === "common_dependencies"
      ? "common dependencies"
      : policy.domainPreset === "package_managers"
        ? "package managers"
        : null;
  const parts = [preset, rules > 0 ? `${rules} rules` : null].filter(Boolean);
  return parts.length > 0 ? `Allowlist (${parts.join(", ")})` : "Allowlist";
}

const KIND_ORDER: EnvironmentDependentKind[] = [
  "agent",
  "mcpGateway",
  "mcpServer",
  "app",
  "skill",
  "knowledgeConnector",
];

const search = (path: string) => (name: string) =>
  `${path}?search=${encodeURIComponent(name)}`;

const KINDS: Record<
  EnvironmentDependentKind,
  {
    one: string;
    many: string;
    icon: ReassignGroup["icon"];
    href: (name: string) => string;
  }
> = {
  agent: { one: "Agent", many: "Agents", icon: Bot, href: search("/agents") },
  mcpGateway: {
    one: "MCP gateway",
    many: "MCP gateways",
    icon: Network,
    href: search("/mcp/gateways"),
  },
  mcpServer: {
    one: "MCP server",
    many: "MCP servers",
    icon: Server,
    href: search("/mcp/registry"),
  },
  app: {
    one: "MCP App",
    many: "MCP Apps",
    icon: AppWindow,
    href: search("/apps"),
  },
  skill: {
    one: "Skill",
    many: "Skills",
    icon: Sparkles,
    href: search("/skills"),
  },
  knowledgeConnector: {
    one: "Knowledge connector",
    many: "Knowledge connectors",
    icon: BookOpen,
    href: () => "/knowledge/connectors",
  },
};
