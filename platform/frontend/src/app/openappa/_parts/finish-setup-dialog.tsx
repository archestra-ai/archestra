"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  GitPullRequestArrow,
  ListChecks,
  LoaderCircle,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { SetupStepper } from "@/components/git/git-setup-chrome";
import { StandardDialog } from "@/components/standard-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  type AppaGithubAppPermissions,
  useAppaGithubAppGrants,
  useAppaGithubSync,
  useAppaGithubSyncing,
  useAppaRepositoryProtection,
  useFreshAppaRepositoryProtection,
  useUpdateAppaGithubSync,
} from "@/lib/openappa-github-sync.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { appaGitHost, shownFailure } from "./appa-git-host";
import {
  type AppPermission,
  appLacksRepositoryAccess,
  appPermissionList,
  appReady,
  GithubAppPermissionsStep,
  missingAppPermissions,
  SetupChecklist,
  unaskedAppPermissions,
} from "./self-service-setup-dialog";

type Status = archestraApiTypes.GetAppaGithubSyncResponses["200"];
type Protection = NonNullable<
  archestraApiTypes.GetAppaRepositoryProtectionResponses["200"]
>;
type Permission = AppPermission;
type Grants = AppaGithubAppPermissions | null;

/** A pull request setup waits on, by what it carries. */
export type SetupPull = {
  kind: "setup" | "files" | "include" | "folders" | "move" | "change";
  number: number;
  url: string;
  /**
   * Why a pull request the App merges by itself has not merged. Only such a
   * pull request carries it: one that merges by itself waits on nobody.
   */
  held?: string;
};

/**
 * What the Git sync setup still waits on, read off the card's status: the
 * GitHub App's permissions, the self-service protection, and the pull
 * requests to merge. Null when nothing does.
 */
export type FinishSetupPieces = {
  /**
   * The App's installation does not include the policy repository: adding
   * it is what waits, and no permission is named meanwhile.
   */
  repositoryAccess: { repo: string } | null;
  permissions: Permission[];
  /**
   * The App's settings already ask for every missing permission: what waits
   * is the installation accepting them.
   */
  permissionsAsked: boolean;
  /** Self-service is on and its ruleset or include is not in place yet. */
  selfService: { directory: string; policyFile: string } | null;
  pulls: SetupPull[];
  /**
   * Self-service is on and nothing includes its folder yet: the wizard opens
   * that pull request itself and lists it with the others.
   */
  includeMissing: boolean;
};

export function finishSetupPieces(
  status: Status,
  protection: Protection | null | undefined,
  /**
   * What GitHub grants the App now. `pending` while it is being read for
   * the first time: no permission is named on a guess meanwhile. Undefined
   * when it could not be read: the last sync's findings stand in.
   */
  grants?: Grants | null | "pending",
): FinishSetupPieces | null {
  const source = status.source;
  if (!source?.repo || !source.path) return null;
  const git = appaGitHost(status);
  const urls = git.urls(source.repo);
  const files = status.templateFiles;
  const repositoryAccess =
    grants && grants !== "pending" && appLacksRepositoryAccess(grants)
      ? { repo: source.repo }
      : null;
  const permissions: Permission[] = [];
  const permissionsAsked =
    !!grants &&
    grants !== "pending" &&
    missingAppPermissions(grants).length > 0 &&
    unaskedAppPermissions(grants).length === 0;
  if (grants === "pending") {
    // Named once GitHub answers.
  } else if (grants) {
    // GitHub's own answer: every permission the App lacks, and no guess at
    // which one a refused check or a withheld file was missing.
    permissions.push(...missingAppPermissions(grants));
  } else {
    // Until GitHub answers, what the last sync ran into. An App grants
    // Workflows; a source read with an access token says what its token
    // lacks on the card instead.
    if (
      source.githubAppConfigId &&
      (files?.state === "needs_permission" || files?.withheld?.length)
    )
      permissions.push("workflows");
    if (
      status.check?.state === "refused" ||
      protection?.branchRules.state === "needs_permission" ||
      protection?.branchRules.checkRule === "unposted"
    )
      permissions.push("checks");
  }
  const pulls: SetupPull[] = [];
  if (source.setupPullRequestNumber)
    pulls.push({
      kind: "setup",
      number: source.setupPullRequestNumber,
      url: urls.changeRequest(source.setupPullRequestNumber),
    });
  // Kept through a failed check too: it still waits for its merge.
  if (files?.pull) pulls.push({ kind: "files", ...files.pull });
  // A pull request the App merges by itself waits on nobody, so it is no
  // step of the setup: only one that something keeps from merging is, and
  // one a person merges.
  const waiting = (
    kind: SetupPull["kind"],
    found:
      | {
          state: string;
          pull?: { number: number; url: string };
          autoMerge?: boolean;
          mergeHeld?: string;
        }
      | undefined,
  ) => {
    if (found?.state !== "pull_open" || !found.pull) return;
    if (found.autoMerge && !found.mergeHeld) return;
    pulls.push({
      kind,
      ...found.pull,
      ...(found.autoMerge && found.mergeHeld ? { held: found.mergeHeld } : {}),
    });
  };
  // The environments' folders brought in line with the environments here.
  waiting("folders", status.environmentFolders);
  // The servers' rules files moved into the environments' folders.
  waiting("move", status.environmentsMove);
  if (
    protection?.include.state === "pull_open" &&
    protection.include.pull &&
    protection.include.pull.number !== source.setupPullRequestNumber
  )
    pulls.push({ kind: "include", ...protection.include.pull });
  // Any other pull request the App merges by itself that something keeps
  // from merging: a moved server's rules, a change a person asked for.
  for (const held of status.heldMerges ?? [])
    if (!pulls.some((pull) => pull.number === held.number))
      pulls.push({
        kind: "change",
        number: held.number,
        url: urls.changeRequest(held.number),
        held: held.reason,
      });
  const includeMissing =
    status.selfService?.enabled === true &&
    protection?.include.state === "missing";
  const selfService =
    status.selfService?.enabled &&
    protection &&
    (protection.branchRules.state !== "active" || includeMissing)
      ? {
          directory: status.selfService?.directory ?? "mcp",
          policyFile: source.path.slice(source.path.lastIndexOf("/") + 1),
        }
      : null;
  if (
    !repositoryAccess &&
    permissions.length === 0 &&
    !selfService &&
    pulls.length === 0
  )
    return null;
  return {
    repositoryAccess,
    permissions,
    permissionsAsked,
    selfService,
    pulls,
    includeMissing,
  };
}

/**
 * The open pull requests the App merges by itself with nothing in their
 * way: no step of the setup, and not merged yet either.
 */
function selfMergingPulls(status: Status | undefined): SetupPull[] {
  const pulls: SetupPull[] = [];
  for (const [kind, found] of [
    ["folders", status?.environmentFolders],
    ["move", status?.environmentsMove],
  ] as const)
    if (
      found?.state === "pull_open" &&
      found.pull &&
      found.autoMerge &&
      !found.mergeHeld
    )
      pulls.push({ kind, ...found.pull });
  return pulls;
}

/**
 * What the Git sync setup still waits on, the same everywhere a page asks:
 * the Git sync settings and every Guardrails page. Null when nothing does.
 */
export function useFinishSetupPieces(): FinishSetupPieces | null {
  const status = useAppaGithubSync().data;
  const protection = useAppaRepositoryProtection(
    status?.selfService?.enabled === true,
  );
  const grants = useSyncedAppGrants(status);
  return status?.source?.interval
    ? finishSetupPieces(status, protection.data, grants)
    : null;
}

/**
 * The App's permissions as GitHub grants them now, for a source that syncs
 * through an App: read when the page shows, again after every sync (Sync
 * now and the scheduled ones), so a permission taken away on GitHub shows
 * with the sync that follows, not when something later fails for it.
 */
function useSyncedAppGrants(
  status: Status | undefined,
): Grants | "pending" | undefined {
  const source = status?.source;
  const viaApp = !!source?.interval && !!source.githubAppConfigId;
  const grants = useAppaGithubAppGrants(viaApp);
  const syncedAt = source?.lastSyncedAt ?? null;
  const readFor = useRef(syncedAt);
  const { refetch, isFetching } = grants;
  useEffect(() => {
    // A read already under way may predate the sync: read again after it.
    if (readFor.current === syncedAt || isFetching) return;
    readFor.current = syncedAt;
    void refetch();
  }, [syncedAt, isFetching, refetch]);
  return viaApp && grants.isPending ? "pending" : grants.data;
}

/** How long after a grant GitHub may still refuse the App's calls. */
const GRANT_SETTLE_MS = 2 * 60_000;
const GRANT_SETTLES_AT_KEY = ["openappa-github-app-grant-settles-at"];

/**
 * Why GitHub refusing the source's App is held back for now, if it is:
 * a permission the App lacks waits (`waits`, the Finish setup notice says
 * it), a grant arrived less than two minutes ago and GitHub can still
 * refuse (`settling`), or GitHub's answer on the permissions is not in yet
 * (`loading`).
 *
 * The time a grant settles is kept in the query cache. The surface that saw
 * the permission arrive holds from that very render; one that opens after
 * it, such as a wizard step, holds for the rest of the same two minutes.
 */
export function useRefusalHold(
  source:
    | { interval?: string | null; githubAppConfigId?: string | null }
    | null
    | undefined,
  pieces: FinishSetupPieces | null,
): { waits: boolean; settling: boolean; loading: boolean; held: boolean } {
  const connected = !!source?.interval;
  const viaApp = connected && !!source?.githubAppConfigId;
  const grants = useAppaGithubAppGrants(viaApp);
  const waits =
    connected && (!!pieces?.repositoryAccess || !!pieces?.permissions.length);
  // When the permissions stopped waiting, as this surface saw it.
  const [waited, setWaited] = useState(waits);
  const [seenSettlesAt, setSeenSettlesAt] = useState(0);
  if (waited !== waits) {
    setWaited(waits);
    if (!waits) setSeenSettlesAt(Date.now() + GRANT_SETTLE_MS);
  }
  const client = useQueryClient();
  useEffect(() => {
    if (seenSettlesAt) client.setQueryData(GRANT_SETTLES_AT_KEY, seenSettlesAt);
  }, [seenSettlesAt, client]);
  const { data: sharedSettlesAt = 0 } = useQuery({
    queryKey: GRANT_SETTLES_AT_KEY,
    queryFn: () => client.getQueryData<number>(GRANT_SETTLES_AT_KEY) ?? 0,
    enabled: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const settlesAt = Math.max(seenSettlesAt, sharedSettlesAt);
  // Render again when the window ends.
  const [, setEnded] = useState(0);
  useEffect(() => {
    const left = settlesAt - Date.now();
    if (left <= 0) return;
    const timer = window.setTimeout(() => setEnded(settlesAt), left);
    return () => window.clearTimeout(timer);
  }, [settlesAt]);
  const settling = settlesAt > Date.now();
  const loading = viaApp && (grants.isPending || grants.isFetching);
  return { waits, settling, loading, held: waits || settling || loading };
}

/**
 * The one notice for whatever the Git sync setup still waits on: the App's
 * permissions, the self-service protection, the pull requests to merge.
 * Finish setup opens the wizard composed from those pieces; who may not
 * change the settings reads the same notice without it.
 */
export function FinishSetupNotice({ pieces }: { pieces: FinishSetupPieces }) {
  const git = appaGitHost(useAppaGithubSync().data);
  const { data: canManage } = useHasPermissions({
    organizationSettings: ["update"],
  });
  return (
    <InlineNotice variant="info">
      <ListChecks aria-hidden />
      <span className="font-medium">Finish the Git sync setup</span>
      <InlineNoticeText className="flex-1">
        {finishSetupSummary(pieces, git.changeRequestShort)}
      </InlineNoticeText>
      {canManage ? (
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="ml-auto"
          data-slot="inline-notice-action"
          onClick={() => openWizard.set(pieces)}
        >
          <span>Finish setup</span>
        </Button>
      ) : null}
    </InlineNotice>
  );
}

/**
 * The wizard {@link FinishSetupNotice} opens, mounted once where the notice
 * shows: in the Guardrails layout and on the Guardrails settings. The notice
 * goes once setup completes, and a wizard of its own would close with it
 * before its Finish step shows what is in place.
 */
export function FinishSetupHost() {
  const pieces = useSyncExternalStore(
    openWizard.subscribe,
    openWizard.get,
    () => null,
  );
  // Leaving the page closes the wizard.
  useEffect(() => () => openWizard.set(null), []);
  return pieces ? (
    <FinishSetupDialog
      pieces={pieces}
      onOpenChange={(open) => {
        if (!open) openWizard.set(null);
      }}
    />
  ) : null;
}

/** The open wizard's pieces as they were when it opened; null while closed. */
const openWizard = (() => {
  let pieces: FinishSetupPieces | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => pieces,
    set: (next: FinishSetupPieces | null) => {
      pieces = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
})();

/** The pieces in a phrase for the card: "grant …, finish …, merge …". */
export function finishSetupSummary(
  pieces: FinishSetupPieces,
  changeRequestShort: string,
): string {
  const parts: string[] = [];
  if (pieces.repositoryAccess)
    parts.push(`give the App access to ${pieces.repositoryAccess.repo}`);
  // Asked for in the App's settings, they wait for one approval on the
  // installation, which names them itself.
  if (pieces.permissions.length)
    parts.push(
      pieces.permissionsAsked
        ? "accept the App's permissions"
        : `grant the App's ${appPermissionList(pieces.permissions)} permission${pieces.permissions.length > 1 ? "s" : ""}`,
    );
  if (pieces.selfService) parts.push("finish the self-service protection");
  if (pieces.pulls.length)
    parts.push(
      `merge ${pieces.pulls
        // A non-breaking space: "PR" and its number wrap as one.
        .map((pull) => `${changeRequestShort}\u00a0#${pull.number}`)
        .join(" and ")}`,
    );
  const sentence = parts.join(", ");
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
}

const PULL_TITLES: Record<SetupPull["kind"], string> = {
  setup: "Initial policy",
  files: "Repository files update",
  include: "Servers' folder include",
  folders: "Environment folders update",
  move: "Server rules move into environments",
  change: "Guardrails rules change",
};

type Step = "app" | "pulls" | "finish";
const STEP_LABELS: Record<Step, string> = {
  app: "GitHub App",
  pulls: "Pull requests",
  finish: "Finish",
};

/**
 * One wizard for whatever setup still waits on, its steps composed from the
 * pieces at hand when it opens: the App's missing permissions, the
 * self-service protection, then the pull requests to merge, waited on like
 * the setup one. Pieces that settle meanwhile show as done. Every step shows
 * its own outcome, so none of its syncs toasts.
 */
function FinishSetupDialog({
  pieces: initial,
  onOpenChange,
}: {
  pieces: FinishSetupPieces;
  onOpenChange: (open: boolean) => void;
}) {
  const query = useAppaGithubSync();
  const git = appaGitHost(query.data);
  const protection = useAppaRepositoryProtection(
    query.data?.selfService?.enabled === true,
  );
  // What waits now: a sync while the wizard is open can find more, such as
  // a pull request it just opened or a permission taken away.
  const grants = useAppaGithubAppGrants(
    !!query.data?.source?.githubAppConfigId,
  );
  const live = query.data
    ? finishSetupPieces(
        query.data,
        protection.data,
        grants.isPending ? "pending" : grants.data,
      )
    : initial;
  // Steps join as something new waits, in their place, and never leave, so
  // the stepper does not jump under the person using it.
  const [steps, setSteps] = useState<Step[]>(() => stepsFor(initial));
  const [current, setCurrent] = useState<Step>(() => steps[0] ?? "finish");
  // Whether the person has moved between steps themselves.
  const [moved, setMoved] = useState(false);
  const goTo = (target: Step) => {
    setMoved(true);
    setCurrent(target);
  };
  const wanted = live ? stepsFor(live) : steps;
  if (wanted.some((entry) => !steps.includes(entry))) {
    const joined = STEP_ORDER.filter(
      (entry) => steps.includes(entry) || wanted.includes(entry),
    );
    setSteps(joined);
    // The App step joining before anything was clicked (GitHub answered on
    // the permissions after the wizard opened) is where the wizard starts:
    // the rest waits on it. Any other step joins without moving the reader.
    if (!moved && !steps.includes("app") && joined.includes("app"))
      setCurrent("app");
  }
  // Permissions the App step asks for: those at hand when it opened, and
  // any found missing since.
  const [needed, setNeeded] = useState<Permission[]>(initial.permissions);
  const unseen = (live?.permissions ?? []).filter(
    (name) => !needed.includes(name),
  );
  if (unseen.length > 0) setNeeded([...needed, ...unseen]);
  // The same for the App's access to the policy repository.
  const [neededAccess, setNeededAccess] = useState(initial.repositoryAccess);
  if (!neededAccess && live?.repositoryAccess)
    setNeededAccess(live.repositoryAccess);
  const index = Math.max(steps.indexOf(current), 0);
  const step = steps[index] ?? "finish";
  const last = index >= steps.length - 1;
  // Every pull request merged: the wizard shows what is in place now.
  const toFinish = useCallback(() => setCurrent("finish"), []);
  const update = useUpdateAppaGithubSync({ quiet: true });
  const syncing = useAppaGithubSyncing();
  // Done syncs at once, so the card shows what was just merged or granted;
  // a sync already running reads the same state, so none is started twice.
  const done = () => {
    if (!syncing) update.mutate({ action: "sync" });
    onOpenChange(false);
  };
  // Opening the wizard syncs, so it starts from what the repository holds
  // and a pull request still to open opens now. The pull requests step
  // syncs as it shows, so a wizard that starts there needs no other.
  const openSynced = useRef(false);
  const { mutate: syncNow } = update;
  const firstStep = steps[0];
  useEffect(() => {
    if (openSynced.current) return;
    openSynced.current = true;
    if (firstStep !== "pulls" && !syncing) syncNow({ action: "sync" });
  }, [firstStep, syncing, syncNow]);
  // The include the self-service folder needs opens as a pull request as
  // soon as it is missing, so the pull requests step lists it with the
  // rest; a setup pull request still to merge takes it onto its branch.
  const fresh = useFreshAppaRepositoryProtection();
  const includeNeeded = live?.includeMissing ?? false;
  const [include, setInclude] = useState<{
    phase: "idle" | "opening" | "opened" | "failed";
    error?: string;
  }>({ phase: "idle" });
  const openInclude = update.mutateAsync;
  const readProtection = fresh.mutateAsync;
  useEffect(() => {
    if (!includeNeeded || include.phase !== "idle") return;
    setInclude({ phase: "opening" });
    openInclude({ action: "include_servers" })
      .then(() => readProtection())
      .then(() => setInclude({ phase: "opened" }))
      .catch((error: unknown) =>
        setInclude({
          phase: "failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
  }, [includeNeeded, include.phase, openInclude, readProtection]);
  // Opening, or about to: the pull requests step waits for its row.
  const includePending =
    include.phase === "opening" || (includeNeeded && include.phase === "idle");
  // Fine only when GitHub grants everything: the Finish step reads the same.
  const ready = appReady(grants.data);
  const header = headerFor(
    step,
    {
      ...initial,
      repositoryAccess: neededAccess,
      permissions: needed,
      pulls: live?.pulls ?? initial.pulls,
    },
    git.changeRequest,
  );
  return (
    <StandardDialog
      open
      onOpenChange={onOpenChange}
      title={header.title}
      description={header.description}
      size="medium"
      bodyClassName="space-y-5"
      footer={
        <>
          {last ? null : (
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              <span>Cancel</span>
            </Button>
          )}
          {last ? (
            <Button type="button" onClick={done}>
              <span>Done</span>
            </Button>
          ) : (
            <Button
              type="button"
              disabled={
                (step === "app" && !ready) ||
                (step === "pulls" && includePending)
              }
              onClick={() => goTo(steps[index + 1] ?? "finish")}
            >
              <span>Continue</span>
            </Button>
          )}
        </>
      }
    >
      {steps.length > 1 ? (
        <SetupStepper
          steps={steps.map((entry) => STEP_LABELS[entry])}
          current={index}
          onSelect={(target) => goTo(steps[target] ?? "finish")}
        />
      ) : null}
      {step === "app" ? (
        <GithubAppPermissionsStep
          grants={grants.data ?? null}
          repo={query.data?.source?.repo}
          loading={grants.isPending}
          error={grants.isError ? grants.error.message : undefined}
          checking={grants.isFetching}
          ready={ready}
          onCheckAgain={() => void grants.refetch()}
          checkedAt={grants.dataUpdatedAt || undefined}
        />
      ) : null}
      {step === "finish" ? <SetupChecklist /> : null}
      {step === "pulls" ? (
        <PullRequestsStep
          initial={initial.pulls}
          changeRequestShort={git.changeRequestShort}
          include={{ pending: includePending, error: include.error }}
          onSettled={toFinish}
        />
      ) : null}
    </StandardDialog>
  );
}

/** The wizard's steps, in this order, for what waits. */
const STEP_ORDER: Step[] = ["app", "pulls", "finish"];

function stepsFor(pieces: FinishSetupPieces | null): Step[] {
  if (!pieces) return ["finish"];
  return [
    ...(pieces.repositoryAccess || pieces.permissions.length
      ? (["app"] as const)
      : []),
    // A permission granted here proposes a pull request on the next sync,
    // and a missing include is opened as one, so either takes the pull
    // requests step.
    ...(pieces.pulls.length ||
    pieces.repositoryAccess ||
    pieces.permissions.length ||
    pieces.includeMissing
      ? (["pulls"] as const)
      : []),
    // Last, and open again at any time: what is in place and what still
    // waits, the self-service ruleset and include among it.
    "finish" as const,
  ];
}

function headerFor(
  step: Step,
  pieces: FinishSetupPieces,
  changeRequest: string,
): { title: string; description: string } {
  if (step === "app" && pieces.repositoryAccess && !pieces.permissions.length)
    return {
      title: "Finish the GitHub App setup",
      description: `The GitHub App has no access to ${pieces.repositoryAccess.repo}, where it reads the policy and opens a ${changeRequest} for each change.`,
    };
  if (step === "app")
    return {
      title: "Finish the GitHub App setup",
      description: `The GitHub App needs ${MORE_PERMISSIONS[pieces.permissions.length] ?? "more permissions"}: ${pieces.permissions.map((name) => permissionPurpose(name, changeRequest)).join("; ")}.`,
    };
  if (step === "finish")
    return {
      title: "Finish setup",
      description: "What is in place, and what still waits for you.",
    };
  // A permission granted on the way opens one more.
  const count = Math.max(pieces.pulls.length, 1);
  return {
    title:
      count === 1
        ? `Merge the ${changeRequest}`
        : `Merge the ${changeRequest}s`,
    description: pieces.pulls.some((pull) => pull.kind === "setup")
      ? "The current policy stays active until the initial policy merges."
      : `Setup finishes once ${count === 1 ? "it merges" : "they merge"}.`,
  };
}

const MORE_PERMISSIONS: Record<number, string> = {
  1: "one more permission",
  2: "two more permissions",
  3: "three more permissions",
  4: "four more permissions",
};

function permissionPurpose(name: Permission, changeRequest: string): string {
  switch (name) {
    case "contents":
      return "Contents reads the policy and writes its changes";
    case "pull_requests":
      return `Pull requests opens a ${changeRequest} for each policy change`;
    case "workflows":
      return `Workflows writes the validation workflow update through a ${changeRequest}`;
    default:
      return `Checks posts the policy check on each ${changeRequest}`;
  }
}

/** How long merged rows show before the wizard moves on to Finish. */
const SETTLED_PAUSE_MS = 1200;

/**
 * The pull requests to merge, as the status reports them now: one sync when
 * the step shows, so its rows start current and a permission just granted
 * opens the pull request it unblocks, and one each time the tab comes back
 * from the host while any still waits. A pull request keeps its row once it
 * merges, marked merged; once a sync finds none waiting, the wizard moves on
 * to its Finish step.
 */
function PullRequestsStep({
  initial,
  changeRequestShort,
  include,
  onSettled,
}: {
  initial: SetupPull[];
  changeRequestShort: string;
  /** The include's pull request the wizard opens: still to come, or failed. */
  include: { pending: boolean; error?: string };
  /** Every pull request merged, as a sync read it: on to Finish. */
  onSettled: () => void;
}) {
  const query = useAppaGithubSync();
  const protection = useAppaRepositoryProtection(
    query.data?.selfService?.enabled === true,
  );
  const refusalHold = useRefusalHold(
    query.data?.source,
    useFinishSetupPieces(),
  );
  const update = useUpdateAppaGithubSync({ quiet: true });
  const syncing = useAppaGithubSyncing();
  const { mutate } = update;
  const live = query.data
    ? (finishSetupPieces(query.data, protection.data)?.pulls ?? [])
    : initial;
  const waiting = live.length > 0;
  // Every pull request the step has shown, those it opened with first.
  const [seen, setSeen] = useState(initial);
  const unseen = live.filter(
    (pull) => !seen.some((entry) => samePull(entry, pull)),
  );
  if (unseen.length > 0) setSeen([...seen, ...unseen]);
  // Whether a sync ended while the step showed: its answer replaces the
  // status before it ends, so the rows are what it read.
  const [synced, setSynced] = useState(false);
  const sync = useCallback(
    () => mutate({ action: "sync" }, { onSuccess: () => setSynced(true) }),
    [mutate],
  );
  // A sync started elsewhere counts too, once it ends.
  const wasSyncing = useRef(syncing);
  useEffect(() => {
    if (wasSyncing.current && !syncing) setSynced(true);
    wasSyncing.current = syncing;
  }, [syncing]);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    // A sync already running reads the same state.
    if (!syncing) sync();
  }, [syncing, sync]);
  useEffect(() => {
    if (!waiting) return;
    const check = () => {
      if (document.visibilityState === "visible" && !syncing) sync();
    };
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [waiting, syncing, sync]);
  const settled = synced && !syncing && !waiting && !include.pending;
  useEffect(() => {
    if (!settled) return;
    const timer = window.setTimeout(onSettled, SETTLED_PAUSE_MS);
    return () => window.clearTimeout(timer);
  }, [settled, onSettled]);
  // A pull request that no longer waits merged, unless a newer one of its
  // kind took its place (GitLab opens each update anew): that one goes.
  // One that stopped waiting on a person can still be open: nothing keeps
  // it from merging any more, and the App merges it within the minute.
  const merging = selfMergingPulls(query.data);
  const rows = seen
    .filter(
      (pull) =>
        live.some((open) => samePull(open, pull)) ||
        !live.some((open) => open.kind === pull.kind),
    )
    .map((pull) => {
      const open = live.find((entry) => samePull(entry, pull));
      const selfMerging = merging.some((entry) => samePull(entry, pull));
      return {
        ...pull,
        held: open?.held,
        selfMerging,
        merged: !open && !selfMerging,
      };
    });
  const checked = query.data?.source?.lastSyncedAt
    ? formatRelativeTimeFromNow(query.data.source.lastSyncedAt).toLowerCase()
    : null;
  // What holds a pull request can be the sync itself: one closed without a
  // merge, a policy that does not validate. GitHub refusing the App for a
  // permission it lacks is the App step's to say, not this one's, and a
  // refusal right after a grant is held as on the card.
  const syncFailure = shownFailure(
    query.data?.source,
    query.data?.source?.lastSyncError,
    refusalHold.held,
  );
  const failures = (
    <>
      {include.error ? (
        <InlineNotice variant="error">
          <AlertTriangle aria-hidden />
          <span className="font-medium">
            {`Could not open the ${changeRequestShort} for the servers' folder`}
          </span>
          <InlineNoticeText className="flex-1">
            {include.error}
          </InlineNoticeText>
        </InlineNotice>
      ) : null}
      {syncFailure ? (
        <InlineNotice variant="error">
          <AlertTriangle aria-hidden />
          <span className="font-medium">Could not sync</span>
          <InlineNoticeText className="flex-1">{syncFailure}</InlineNoticeText>
        </InlineNotice>
      ) : null}
    </>
  );
  // The include's pull request is still being opened: its row waits for it.
  const opening =
    include.pending && !rows.some((pull) => pull.kind === "include");
  if (rows.length === 0 && !opening)
    return (
      <div className="space-y-3">
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          {syncing ? (
            <LoaderCircle className="size-4 animate-spin" aria-hidden />
          ) : (
            <CheckCircle2
              className="size-4 text-emerald-600 dark:text-emerald-400"
              aria-hidden
            />
          )}
          <span>
            {syncing
              ? "Syncing…"
              : `Nothing waits for a ${changeRequestShort}.`}
          </span>
        </p>
        {failures}
      </div>
    );
  return (
    <div className="space-y-3">
      <div className="divide-y rounded-lg border bg-card" aria-live="polite">
        {rows.map((pull) => (
          <div
            key={`${pull.kind}-${pull.number}`}
            className="flex items-center gap-3 p-4"
          >
            <div className="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted">
              <GitPullRequestArrow className="size-4 text-muted-foreground" />
            </div>
            <div className="min-w-0 flex-1">
              <a
                className="block truncate text-sm font-medium hover:underline underline-offset-4"
                href={pull.url}
                target="_blank"
                rel="noreferrer"
              >
                {PULL_TITLES[pull.kind]}{" "}
                <span className="font-normal text-muted-foreground">
                  #{pull.number}
                </span>
              </a>
              <p className="flex items-center gap-1 text-xs text-muted-foreground">
                {pull.merged ? (
                  <span>Merged</span>
                ) : pull.held ? (
                  <span className="text-pretty">
                    {`Did not merge by itself: ${pull.held}.`}
                  </span>
                ) : pull.selfMerging ? (
                  <>
                    <LoaderCircle className="size-3 animate-spin" aria-hidden />
                    <span>Merges by itself once its checks pass</span>
                  </>
                ) : (
                  <>
                    <LoaderCircle
                      className={cn("size-3", syncing && "animate-spin")}
                      aria-hidden
                    />
                    <span>
                      {syncing
                        ? "Checking…"
                        : checked
                          ? `Waiting for merge · checked ${checked}`
                          : "Waiting for merge"}
                    </span>
                  </>
                )}
              </p>
            </div>
            {pull.merged ? (
              <Badge variant="outline">
                <CheckCircle2 className="text-emerald-600 dark:text-emerald-400" />
                <span>Merged</span>
              </Badge>
            ) : pull.selfMerging ? null : (
              <Button asChild size="sm" variant="outline">
                <a href={pull.url} target="_blank" rel="noreferrer">
                  <span>Review and merge</span>
                  <ExternalLink className="size-3" aria-hidden />
                </a>
              </Button>
            )}
          </div>
        ))}
        {opening ? (
          <div className="flex items-center gap-3 p-4">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted">
              <GitPullRequestArrow className="size-4 text-muted-foreground" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">
                {PULL_TITLES.include}
              </p>
              <p className="flex items-center gap-1 text-xs text-muted-foreground">
                <LoaderCircle className="size-3 animate-spin" aria-hidden />
                <span>{`Opening the ${changeRequestShort}…`}</span>
              </p>
            </div>
          </div>
        ) : null}
      </div>
      {failures}
    </div>
  );
}

function samePull(left: SetupPull, right: SetupPull): boolean {
  return left.kind === right.kind && left.number === right.number;
}
