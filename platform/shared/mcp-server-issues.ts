import { ARCHESTRA_MCP_CATALOG_ID } from "./archestra-mcp-server";
import {
  classifyMcpRuntimeAlert,
  createMcpServerAlertFingerprint,
  mcpRuntimeAlertSource,
} from "./mcp-alert-fingerprint";
import type { McpDeploymentStatusEntry } from "./websocket";

/**
 * The one rule for "which MCP servers need attention", shared by the sidebar
 * count, the registry list's audience facets, the table Status column and the
 * cards. There is no state mapping to maintain: a server is flagged exactly
 * when an error payload says it cannot operate, and the payload itself says
 * why. Three sources, three statuses:
 *
 *   localInstallationError   Failed to start          fix the configuration
 *   deployment failed/gone   Not running              logs, then restart
 *   oauthRefreshError        Needs re-authentication  sign in again
 *
 * Everything else is normal operation or transient progress and never raises
 * an alert: pending installs, image approval, reinstall hints, a pod that is
 * merely starting. A healthy running pod also clears the flag regardless of
 * what stale state the server row carries — the running pod is proof the
 * installation works.
 *
 * `attentionCatalogIds` is the single predicate behind every number the
 * registry prints. Its `audience` argument is a whole item's bucket
 * (`bucketOf`), never an individual `issue.audience`: an item carrying one of
 * your faults and one of somebody else's is yours alone, so it appears once
 * and is counted once. The built-in Archestra catalog entry is excluded inside
 * the predicate, because the list excludes it too, and a badge counting rows
 * the list refuses to render sends people looking for something that is not
 * there.
 */
export type McpServerIssueKind =
  | "failed-to-start"
  | "not-running"
  | "needs-reauth";

/** Who can clear the issue from where they are. */
export type McpServerIssueAudience =
  /** The viewer can act on it (re-authenticate, fix the configuration). */
  | "you"
  /** Somebody else's connection; only they or an admin can act. */
  | "others";

export interface McpServerIssue {
  kind: McpServerIssueKind;
  audience: McpServerIssueAudience;
  catalogId: string;
  /** The install this issue is about; absent for catalog-scope issues. */
  serverId?: string;
  /** The error text that raised the issue, tidied for display. */
  detail: string | null;
  /** When the issue started, if the source records it. */
  since: string | null;
  /** Stable for this failure episode; changes when the underlying state does. */
  fingerprint: string;
  /**
   * The viewer silenced this issue for themselves. It leaves every count and
   * still renders under the Muted facet, so the state stays visible.
   */
  muted: boolean;
  /**
   * The note the viewer gave when they muted it, so the surfaces that show the
   * mute can show why it is muted. Null whenever `muted` is false, and also
   * whenever the mute is somebody else's: the API returns only the caller's
   * own mutes, so nobody ever reads a colleague's note here.
   */
  mutedReason: string | null;
  /**
   * Set on needs-reauth issues: true when the broken connection is one the
   * viewer's own tool calls resolve to. False means it is a team or org
   * connection the viewer only sees because they may re-authenticate it.
   */
  onViewerConnection?: boolean;
  /**
   * Set on not-running issues the runtime raised because it holds no
   * deployment at all for the install, as opposed to one that keeps failing.
   */
  noDeployment?: boolean;
  /**
   * The viewer reaches the item only through Admin access. Its issues still
   * show on the item's row and page, but no facet counts them and they are
   * not ranked, unless they are `viewerOwned`: the count and Action required
   * cover what the default list shows, plus the viewer's own connections and
   * installs wherever they are.
   */
  adminAccessOnly?: boolean;
  /**
   * Set with `adminAccessOnly` when the issue is on a personal connection or
   * install the viewer owns.
   */
  viewerOwned?: boolean;
}

/** One of the viewer's own alert dismissals, as the issue rule reads it. */
type AlertMuteForIssues = {
  issueKind: string;
  mcpServerId: string | null;
  issueFingerprint: string;
  reason: string;
};

/**
 * The catalog item fields the rule reads. Structural, so the browser's API
 * rows and the server's own rows both fit.
 */
export type CatalogItemForIssues = {
  id: string;
  serverType: string;
  multitenant: boolean;
  alertMutes?: AlertMuteForIssues[] | null;
  dynamicConnectionMcpServerId: string | null;
  /** The viewer reaches the item only through Admin access. */
  adminAccessOnly?: boolean;
};

/** The install fields the rule reads. */
export type InstalledServerForIssues = {
  id: string;
  catalogId: string | null;
  ownerId: string | null;
  scope?: string | null;
  teamId: string | null;
  canUseCredential?: boolean;
  localInstallationStatus?: string | null;
  localInstallationError: string | null;
  oauthRefreshError?: unknown;
  oauthRefreshErrorMessage: string | null;
  oauthRefreshErrorDescription: string | null;
  oauthRefreshFailedAt: string | Date | null;
  updatedAt: string | Date;
  alertMutes?: AlertMuteForIssues[] | null;
};

/** What the viewer may do — resolved by the caller from session + permissions. */
export interface IssueViewer {
  userId: string | null;
  /** May re-authenticate this connection (owner, team manager or admin). */
  canReauthenticate: (server: InstalledServerForIssues) => boolean;
  /** mcpServerInstallation:admin — may act on any install, not just their own. */
  canManageInstalls: boolean;
}

export interface McpServerIssueKindMeta {
  kind: McpServerIssueKind;
  /** Status string shown on pills, rows and cards. */
  label: string;
}

// Ordered by how urgently the operator has to act — this is the order pills,
// filter options and rows render in.
export const MCP_SERVER_ISSUE_KINDS: McpServerIssueKindMeta[] = [
  { kind: "failed-to-start", label: "Failed to start" },
  { kind: "not-running", label: "Not running" },
  { kind: "needs-reauth", label: "Needs re-authentication" },
];

const KIND_META = new Map(MCP_SERVER_ISSUE_KINDS.map((m) => [m.kind, m]));
const KIND_ORDER = new Map(MCP_SERVER_ISSUE_KINDS.map((m, i) => [m.kind, i]));

export function getMcpServerIssueKindMeta(
  kind: McpServerIssueKind,
): McpServerIssueKindMeta {
  // Every kind is registered above; the fallback only satisfies the type.
  return KIND_META.get(kind) ?? MCP_SERVER_ISSUE_KINDS[0];
}

/**
 * Per-catalog-item issues, keyed by catalog id; items with nothing to report
 * are absent. Issues within an item are sorted by kind order.
 */
export function computeMcpServerIssues({
  items,
  servers,
  deploymentStatuses,
  viewer,
}: {
  items: CatalogItemForIssues[];
  servers: InstalledServerForIssues[];
  deploymentStatuses: Record<string, McpDeploymentStatusEntry>;
  viewer: IssueViewer;
}): Map<string, McpServerIssue[]> {
  const serversByCatalog = new Map<string, InstalledServerForIssues[]>();
  for (const s of servers) {
    if (!s.catalogId) continue;
    const list = serversByCatalog.get(s.catalogId);
    if (list) list.push(s);
    else serversByCatalog.set(s.catalogId, [s]);
  }

  const result = new Map<string, McpServerIssue[]>();
  for (const item of items) {
    const issues = computeItemIssues({
      item,
      servers: serversByCatalog.get(item.id) ?? [],
      deploymentStatuses,
      viewer,
    });
    if (issues.length > 0) result.set(item.id, issues);
  }
  return result;
}

// ===== Facets =====

/**
 * The facets the registry list can be narrowed to. "you" and "others" are
 * audience facets and never overlap, so an item belongs to exactly one of
 * them. "muted" cuts across both: it holds whatever the viewer has silenced
 * for themselves, which is precisely what the other two leave out.
 */
export type McpServerAttentionFacet = "you" | "others" | "muted";

/**
 * The catalog ids in one facet, and the only place membership is decided. The
 * sidebar badge, the facet counts in the list toolbar and the rows the list
 * renders all call this, so the three cannot drift apart.
 *
 * `audience` selects on the item's bucket (`bucketOf`), not on an individual
 * `issue.audience`: an item with one of your faults and one of somebody else's
 * is yours only, listed once and counted once.
 */
export function attentionCatalogIds(
  issuesByCatalog: Map<string, McpServerIssue[]>,
  { audience }: { audience: McpServerAttentionFacet },
): string[] {
  const ids: string[] = [];
  for (const [catalogId, issues] of issuesByCatalog) {
    // The built-in Archestra entry cannot be installed, reinstalled or
    // re-authenticated, and the list never shows it.
    if (catalogId === ARCHESTRA_MCP_CATALOG_ID) continue;
    // Neither does the default list show an item reached only through Admin
    // access, so only the viewer's own connections and installs on it count.
    const counted = countedIssues(issues);
    if (counted.length === 0) continue;
    const matches =
      audience === "muted"
        ? counted.some((issue) => issue.muted)
        : audienceFacetOf(counted) === audience;
    if (matches) ids.push(catalogId);
  }
  return ids;
}

/**
 * How many items in one facet carry each kind of issue, in declared kind
 * order, omitting kinds with no items. Counts items, like
 * `attentionCatalogIds`, so an item with two kinds appears under both and the
 * per-kind counts may sum to more than the facet total.
 */
export function attentionKindCounts(
  issuesByCatalog: Map<string, McpServerIssue[]>,
  { audience }: { audience: McpServerAttentionFacet },
): { kind: McpServerIssueKind; count: number }[] {
  const counts = new Map<McpServerIssueKind, number>();
  for (const catalogId of attentionCatalogIds(issuesByCatalog, { audience })) {
    const kinds = new Set(
      facetIssues(countedIssues(issuesByCatalog.get(catalogId)), audience).map(
        (issue) => issue.kind,
      ),
    );
    for (const kind of kinds) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return MCP_SERVER_ISSUE_KINDS.flatMap(({ kind }) => {
    const count = counts.get(kind) ?? 0;
    return count > 0 ? [{ kind, count }] : [];
  });
}

export function attentionSortRank(
  issues: McpServerIssue[] | undefined,
): number {
  return facetIssues(countedIssues(issues), "you").length > 0 ? 0 : 2;
}

/**
 * The attention order as rank tiers. There is one: the items the viewer must
 * act on. Other people's and dismissed issues follow unranked with healthy
 * items. The tier is sorted, so equal inputs give equal tiers wherever they
 * are computed.
 */
export function attentionRankTiers(
  issuesByCatalog: Map<string, McpServerIssue[]>,
): string[][] {
  const actionable: string[] = [];
  for (const [catalogId, issues] of issuesByCatalog) {
    if (attentionSortRank(issues) === 0) actionable.push(catalogId);
  }
  return [actionable.sort()];
}

/**
 * The one issue an item's status shows. The viewer's own live issue comes
 * first, because that is what ranked the item and what its actions fix; a
 * colleague's expired sign-in on the same item must not stand in for it. Then
 * anyone else's live issue, then a muted one, so an item whose only trouble
 * was dismissed still says what it was. Within each, the worst kind first,
 * since issues are kind-ordered.
 */
export function statusIssueOf(
  issues: McpServerIssue[] | undefined,
): McpServerIssue | null {
  const all = issues ?? [];
  return (
    facetIssues(all, "you")[0] ??
    all.find((issue) => !issue.muted) ??
    all[0] ??
    null
  );
}

/**
 * Who may re-authenticate one connection. A personal connection is its owner's
 * alone: re-authenticating signs in with the caller's own account, so anyone
 * else would replace the owner's sign-in with theirs. Installation admins may
 * act on team and org connections; otherwise a member of the connection's team
 * with update. Every path needs create.
 */
export function canReauthenticateConnection({
  server,
  viewer,
}: {
  server: {
    scope?: string | null;
    teamId?: string | null;
    ownerId?: string | null;
  };
  viewer: {
    userId: string | null | undefined;
    teamIds: ReadonlySet<string> | undefined;
    canCreate: boolean;
    canUpdate: boolean;
    isInstallsAdmin: boolean;
  };
}): boolean {
  const scope = server.scope ?? (server.teamId ? "team" : "personal");
  if (scope === "personal") {
    return viewer.canCreate && server.ownerId === viewer.userId;
  }
  if (viewer.isInstallsAdmin) return true;
  if (!viewer.canCreate) return false;
  if (scope === "org") return false;
  if (!viewer.canUpdate) return false;
  return !!server.teamId && !!viewer.teamIds?.has(server.teamId);
}

/**
 * Which audience an item belongs to: "you" if any of its issues is the
 * viewer's to fix, else "others". Muted issues are excluded by the caller,
 * not here — the server page shows the true bucket whether or not the viewer
 * silenced the alert.
 */
export function bucketOf(issues: McpServerIssue[]): McpServerIssueAudience {
  return issues.some((i) => i.audience === "you") ? "you" : "others";
}

/** The issues one facet is about, in the order the kinds are declared. */
export function facetIssues(
  issues: McpServerIssue[],
  facet: McpServerAttentionFacet,
): McpServerIssue[] {
  if (facet === "muted") return issues.filter((i) => i.muted);
  const live = issues.filter((i) => !i.muted);
  return live.filter(
    (i) => i.audience === (facet === "you" ? "you" : "others"),
  );
}

/**
 * Whether the viewer may repair one install: fix its configuration, restart
 * its pod or remove it. An installs admin may act on anybody's, everybody
 * else only on their own.
 */
export function canFixInstall({
  server,
  viewer,
}: {
  server: Pick<InstalledServerForIssues, "ownerId">;
  viewer: Pick<IssueViewer, "userId" | "canManageInstalls">;
}): boolean {
  return viewer.canManageInstalls || server.ownerId === viewer.userId;
}

/**
 * Whether the viewer may reinstall one flagged install. A personal install
 * that owes new values waits for its owner: those values are the owner's own
 * credentials, so an installs admin has nothing to enter for them.
 */
export function canReinstallInstall({
  server,
  viewer,
}: {
  server: {
    ownerId: string | null;
    scope?: string | null;
    teamId: string | null;
    reinstallReason?: string | null;
  };
  viewer: Pick<IssueViewer, "userId" | "canManageInstalls">;
}): boolean {
  const scope = server.scope ?? (server.teamId ? "team" : "personal");
  if (scope === "personal" && server.reinstallReason === "new-input") {
    return server.ownerId === viewer.userId;
  }
  return canFixInstall({ server, viewer });
}

/**
 * What the status means and what clears it, in the words a row or banner
 * shows under the status pill. `what` states the condition; `fix` names the
 * concrete next step. `whoActs` names the role that can take that step when
 * the viewer cannot.
 */
export function describeMcpServerIssue(
  issue: McpServerIssue,
  /** What one running server is called by the orchestrator. */
  workload: "pod" | "container" = "pod",
): {
  what: string;
  fix: string;
  whoActs: string;
} {
  switch (issue.kind) {
    case "failed-to-start":
      return {
        what: "The server could not start.",
        fix: "Check the logs for the error, then correct the image, command, arguments or environment variables in the configuration.",
        whoActs: INSTALL_OWNER_OR_ADMIN_ACTS,
      };
    case "not-running":
      if (issue.noDeployment) {
        return {
          what: `No ${workload} is running for this server, although it installed successfully.`,
          fix: `Restart its ${workload}s to create the ${workload} again.`,
          whoActs: `Someone who can edit this MCP server can restart its ${workload}s.`,
        };
      }
      return {
        what: "The server keeps crashing after a successful install.",
        fix: "Check the logs; if the configuration is right, restart the server from its page.",
        whoActs: INSTALL_OWNER_OR_ADMIN_ACTS,
      };
    case "needs-reauth":
      return {
        what: "The provider rejected the stored token, so this connection's tools fail.",
        fix: "Sign in to the provider again to restore the connection.",
        whoActs:
          "Only the person who owns this connection can sign in to the provider again.",
      };
    default:
      return { what: issue.detail ?? "", fix: "", whoActs: "" };
  }
}

const INSTALL_OWNER_OR_ADMIN_ACTS =
  "Whoever installed this connection, or an MCP installations admin, can fix it.";

/**
 * The neutral notice for someone who manages team or org connections when only
 * connections their own calls do not use lost their sign-in: a count, not
 * "sign in again", because the viewer's own calls do not go through those
 * connections. Null when the issues are not exactly that case, so callers
 * fall back to `describeMcpServerIssue`.
 */
export function describeOtherConnectionsReauth(
  issues: McpServerIssue[],
): string | null {
  const others = issues.filter(
    (issue) =>
      issue.kind === "needs-reauth" &&
      issue.audience === "others" &&
      !issue.muted &&
      issue.onViewerConnection === false,
  );
  if (others.length === 0 || others.length !== issues.length) return null;
  const count = others.length;
  return count === 1
    ? "1 other connection needs re-authentication. Its owner has to sign in to the provider again; the connections list marks it."
    : `${count} other connections need re-authentication. Their owners have to sign in to the provider again; the connections list marks them.`;
}

/**
 * A runtime / install error for a surface that already names the server: the
 * "Deployment mcp-<name>-<hash> failed: " prefix and the kubelet's
 * "container=… pod=…(uid)" identifiers only push the cause off screen, so
 * they are dropped. The Logs tab still shows the raw message.
 */
export function tidyMcpServerErrorText(
  text: string | null | undefined,
): string | null {
  const trimmed = text?.trim();
  if (!trimmed) return null;
  // Words and the whitespace between them, so an identifier leaves with the
  // whitespace before it. A regex that starts with `\s+` rescans long
  // whitespace runs and slows down on crafted input.
  const parts = trimmed
    .replace(/^Deployment \S+ failed:\s*/i, "")
    .split(/(\s+)/);
  let kept = parts[0] ?? "";
  for (let i = 2; i < parts.length; i += 2) {
    if (!/^(?:container|pod)=\S/.test(parts[i] ?? "")) {
      kept += `${parts[i - 1]}${parts[i]}`;
    }
  }
  return kept.trim();
}

/**
 * The deployment status of each install on a multitenant catalog. One
 * deployment serves every install on such a catalog, but the runtime reports
 * status per install, and a backend process that never loaded an install
 * reports it "not created" while the pod it shares is up. Each such install
 * takes the shared deployment's entry from a sibling that has one, preferring
 * a running or idle one. When no install has an entry, the deployment really
 * is missing and every entry stays as reported.
 */
export function withSharedMultitenantStatuses({
  serverIds,
  deploymentStatuses,
}: {
  serverIds: readonly string[];
  deploymentStatuses: Record<string, McpDeploymentStatusEntry>;
}): Record<string, McpDeploymentStatusEntry> {
  const reported = serverIds.flatMap((id) => {
    const entry = deploymentStatuses[id];
    return entry && entry.state !== "not_created" ? [entry] : [];
  });
  const shared =
    reported.find(
      (entry) => entry.state === "running" || entry.state === "hibernated",
    ) ?? reported[0];
  if (!shared) return deploymentStatuses;
  const result = { ...deploymentStatuses };
  for (const id of serverIds) {
    const entry = result[id];
    if (!entry || entry.state === "not_created") result[id] = shared;
  }
  return result;
}

// ===== Internal pieces =====

/**
 * The issues the counts and the attention order read: all but those on an
 * item reached only through Admin access that are not the viewer's own.
 */
function countedIssues(issues: McpServerIssue[] | undefined): McpServerIssue[] {
  return (issues ?? []).filter(
    (issue) => !issue.adminAccessOnly || issue.viewerOwned,
  );
}

/**
 * The audience facet an item lands in, or null when it has nothing
 * outstanding left. Muted issues are dropped first: a muted item leaves both
 * audience counts and is reached through the Muted facet instead.
 */
function audienceFacetOf(
  issues: McpServerIssue[],
): Exclude<McpServerAttentionFacet, "muted"> | null {
  const live = issues.filter((issue) => !issue.muted);
  if (live.length === 0) return null;
  return bucketOf(live);
}

function compareKinds(a: McpServerIssueKind, b: McpServerIssueKind): number {
  return (KIND_ORDER.get(a) ?? 0) - (KIND_ORDER.get(b) ?? 0);
}

function computeItemIssues({
  item,
  servers,
  deploymentStatuses,
  viewer,
}: {
  item: CatalogItemForIssues;
  servers: InstalledServerForIssues[];
  deploymentStatuses: Record<string, McpDeploymentStatusEntry>;
  viewer: IssueViewer;
}): McpServerIssue[] {
  const issues: McpServerIssue[] = [];
  const isLocal = item.serverType === "local";
  const viewerCanFix = (s: InstalledServerForIssues) =>
    canFixInstall({ server: s, viewer });
  // The viewer's own personal connection or install: theirs to fix wherever
  // the item sits, so it counts even on an item reached only through Admin
  // access. Marked only there, the one place it changes a count.
  const viewerOwns = (s: InstalledServerForIssues) =>
    !!item.adminAccessOnly &&
    !!viewer.userId &&
    s.ownerId === viewer.userId &&
    !s.teamId &&
    s.scope !== "org";
  const push = (
    input: Omit<
      McpServerIssue,
      "catalogId" | "detail" | "since" | "fingerprint" | "muted" | "mutedReason"
    > &
      Partial<
        Pick<McpServerIssue, "detail" | "since" | "muted" | "mutedReason">
      > & { fingerprintSource?: string | null },
  ) => {
    const { fingerprintSource, ...issue } = input;
    const fingerprint = createMcpServerAlertFingerprint({
      kind: issue.kind,
      catalogId: item.id,
      serverId: issue.serverId,
      source: fingerprintSource ?? issue.since ?? issue.detail ?? "current",
    });
    const dismissals = [
      ...(item.alertMutes ?? []),
      ...(issue.serverId
        ? (servers.find((server) => server.id === issue.serverId)?.alertMutes ??
          [])
        : []),
    ];
    const dismissal = dismissals.find(
      (candidate) =>
        candidate.issueKind === issue.kind &&
        candidate.mcpServerId === (issue.serverId ?? null) &&
        candidate.issueFingerprint === fingerprint,
    );
    issues.push({
      catalogId: item.id,
      detail: null,
      since: null,
      fingerprint,
      muted: !!dismissal,
      mutedReason: dismissal?.reason ?? null,
      ...(item.adminAccessOnly ? { adminAccessOnly: true } : {}),
      ...issue,
    });
  };

  // Local servers: the row's installation error and the runtime's deployment
  // state are the error payloads. Multi-tenant rows alias one pod, so
  // collapse siblings by deployment identity.
  if (isLocal) {
    const statuses = item.multitenant
      ? withSharedMultitenantStatuses({
          serverIds: servers.map((server) => server.id),
          deploymentStatuses,
        })
      : deploymentStatuses;
    const sharedInstallFailureSource = item.multitenant
      ? mcpRuntimeAlertSource({
          serverId: `catalog:${item.id}`,
          deploymentName: item.id,
          state: "failed",
          error: JSON.stringify(
            servers
              .filter((server) => server.localInstallationStatus === "error")
              .map((server) => server.localInstallationError ?? "")
              .sort(),
          ),
        })
      : null;
    const seenDeployments = new Set<string>();
    for (const s of servers) {
      const entry = statuses[s.id];
      // A healthy or on-demand pod proves the current installation works,
      // whatever stale state the row carries.
      if (entry?.state === "running" || entry?.state === "hibernated") {
        continue;
      }
      const installFailed = s.localInstallationStatus === "error";
      const kind = classifyMcpRuntimeAlert({
        runtimeState: entry?.state,
        runtimeError: entry?.error,
        installationStatus: s.localInstallationStatus,
      });
      if (!kind) continue;
      const key =
        entry?.deploymentName ??
        entry?.podName ??
        (item.multitenant ? `catalog:${item.id}` : s.id);
      if (seenDeployments.has(key)) continue;
      seenDeployments.add(key);
      const installError = tidyMcpServerErrorText(s.localInstallationError);
      push({
        kind,
        audience: viewerCanFix(s) ? "you" : "others",
        serverId: item.multitenant ? undefined : s.id,
        ...((item.multitenant ? servers.some(viewerOwns) : viewerOwns(s))
          ? { viewerOwned: true }
          : {}),
        ...(kind === "not-running" && entry?.state === "not_created"
          ? { noDeployment: true }
          : {}),
        detail:
          kind === "failed-to-start" && installError
            ? installError
            : entry
              ? formatRuntimeDetail(entry)
              : null,
        fingerprintSource:
          kind === "failed-to-start" && installFailed
            ? item.multitenant
              ? sharedInstallFailureSource
              : String(
                  s.updatedAt instanceof Date
                    ? s.updatedAt.toISOString()
                    : s.updatedAt,
                )
            : mcpRuntimeAlertSource({
                serverId: item.multitenant ? `catalog:${item.id}` : s.id,
                deploymentName: entry?.deploymentName,
                podName: entry?.podName,
                state: entry?.state ?? kind,
                error: entry?.error ?? null,
                restartCount: entry?.restartCount ?? 0,
              }),
      });
    }
  }

  // OAuth refresh failures are per connection: each has to be
  // re-authenticated by whoever owns it, so no dedup. Only the connection the
  // viewer's own calls resolve to is theirs to fix. Anybody else's reaches
  // only someone who may re-authenticate it, and never as "sign in again". A
  // colleague's personal connection reaches nobody but its owner, admins
  // included: only the owner can sign in to it again, so for anyone else it
  // is somebody else's notification.
  const viewerConnections = viewerConnectionIds({
    item,
    servers,
    userId: viewer.userId,
  });
  for (const s of servers) {
    if (!s.oauthRefreshError) continue;
    const onViewerConnection = viewerConnections.has(s.id);
    const canReauthenticate = viewer.canReauthenticate(s);
    if (!onViewerConnection && !canReauthenticate) continue;
    push({
      kind: "needs-reauth",
      audience: onViewerConnection && canReauthenticate ? "you" : "others",
      onViewerConnection,
      ...(viewerOwns(s) ? { viewerOwned: true } : {}),
      serverId: s.id,
      detail:
        s.oauthRefreshErrorDescription ?? s.oauthRefreshErrorMessage ?? null,
      since: isoOrNull(s.oauthRefreshFailedAt),
      fingerprintSource: isoOrNull(s.oauthRefreshFailedAt),
    });
  }

  return issues.sort((a, b) => compareKinds(a.kind, b.kind));
}

/**
 * The connections the viewer's tool calls resolve to, mirroring the backend's
 * runtime resolution: a catalog-pinned connection serves every caller;
 * otherwise the viewer's own personal connection, then a team connection
 * they can use, then an org-wide one. Every connection on the winning tier
 * counts, since the backend's pick among several team connections is not
 * visible here.
 */
function viewerConnectionIds({
  item,
  servers,
  userId,
}: {
  item: CatalogItemForIssues;
  servers: InstalledServerForIssues[];
  userId: string | null;
}): Set<string> {
  const pinned = item.dynamicConnectionMcpServerId
    ? servers.find((s) => s.id === item.dynamicConnectionMcpServerId)
    : undefined;
  if (pinned) return new Set([pinned.id]);
  const tiers = [
    servers.filter(
      (s) => !!userId && s.ownerId === userId && !s.teamId && s.scope !== "org",
    ),
    servers.filter((s) => !!s.teamId && s.canUseCredential),
    servers.filter((s) => s.scope === "org"),
  ];
  const winning = tiers.find((tier) => tier.length > 0) ?? [];
  return new Set(winning.map((s) => s.id));
}

/**
 * The runtime's message for the detail block, or null when it only restates
 * the status: "Deployment not created" says nothing the sentence above it
 * does not.
 */
function formatRuntimeDetail(entry: McpDeploymentStatusEntry): string | null {
  if (
    entry.state === "not_created" &&
    !entry.error?.trim() &&
    entry.message === RUNTIME_NOT_CREATED_MESSAGE
  ) {
    return null;
  }
  const base = tidyMcpServerErrorText(entry.error) ?? entry.message;
  return entry.restartCount && entry.restartCount > 0
    ? `${base} · ${entry.restartCount} restart${entry.restartCount === 1 ? "" : "s"}`
    : base;
}

/** The runtime's message for an install it holds no deployment for. */
const RUNTIME_NOT_CREATED_MESSAGE = "Deployment not created";

function isoOrNull(value: string | Date | null | undefined): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : value;
}
