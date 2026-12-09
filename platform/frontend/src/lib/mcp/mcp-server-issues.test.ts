// @vitest-environment node
import {
  ARCHESTRA_MCP_CATALOG_ID,
  type McpDeploymentStatusEntry,
  withSharedMultitenantStatuses,
} from "@archestra/shared";
import { describe, expect, it } from "vitest";
import {
  attentionCatalogIds,
  attentionKindCounts,
  attentionRankTiers,
  attentionSortRank,
  bucketOf,
  type CatalogItemForIssues,
  canFixInstall,
  canReinstallInstall,
  computeMcpServerIssues,
  describeMcpServerIssue,
  describeOtherConnectionsReauth,
  facetIssues,
  type InstalledServerForIssues,
  type IssueViewer,
  statusIssueOf,
} from "./mcp-server-issues";

const ME = "user-me";
const OTHER = "user-other";

function item(
  overrides: Partial<CatalogItemForIssues> & { id: string },
): CatalogItemForIssues {
  return {
    serverType: "local",
    multitenant: false,
    dynamicConnectionMcpServerId: null,
    ...overrides,
  };
}

function server(
  overrides: Partial<InstalledServerForIssues> & {
    id: string;
    catalogId: string;
  },
): InstalledServerForIssues {
  // The generated API type declares the two enums non-nullable although the
  // API sends null when there is nothing to report; the cast mirrors reality.
  return {
    ownerId: ME,
    scope: "personal",
    teamId: null,
    canUseCredential: true,
    localInstallationStatus: "success",
    localInstallationError: null,
    oauthRefreshError: null,
    oauthRefreshErrorMessage: null,
    oauthRefreshErrorDescription: null,
    oauthRefreshFailedAt: null,
    updatedAt: "2026-08-01T00:00:00.000Z",
    alertMutes: [],
    ...overrides,
  } as InstalledServerForIssues;
}

function reauthMute({
  catalogId,
  serverId,
}: {
  catalogId: string;
  serverId: string;
}): NonNullable<InstalledServerForIssues["alertMutes"]>[number] & {
  catalogId: string;
  mutedAt: string;
} {
  return {
    catalogId,
    mcpServerId: serverId,
    issueKind: "needs-reauth",
    issueFingerprint: "v1:needs-reauth:current",
    reason: "Owner is on leave",
    mutedAt: "2026-08-19T09:00:00.000Z",
  };
}

function entry(
  overrides: Partial<McpDeploymentStatusEntry> & {
    state: McpDeploymentStatusEntry["state"];
  },
): McpDeploymentStatusEntry {
  return { message: "", error: null, ...overrides };
}

// A plain member: owns their connections, no admin rights.
const member: IssueViewer = {
  userId: ME,
  canReauthenticate: (s) => s.ownerId === ME,
  canManageInstalls: false,
};
// Re-authenticating a personal connection is its owner's alone, admin or not.
const admin: IssueViewer = {
  userId: ME,
  canReauthenticate: (s) => s.scope !== "personal" || s.ownerId === ME,
  canManageInstalls: true,
};

describe("computeMcpServerIssues", () => {
  it("reports nothing for healthy catalogs", () => {
    const issues = computeMcpServerIssues({
      items: [item({ id: "a" }), item({ id: "r", serverType: "remote" })],
      servers: [server({ id: "s1", catalogId: "a" })],
      deploymentStatuses: { s1: entry({ state: "running" }) },
      viewer: member,
    });
    expect(issues.size).toBe(0);
  });

  it("reports nothing while an install is merely pending or a pod is starting", () => {
    const issues = computeMcpServerIssues({
      items: [item({ id: "a" }), item({ id: "b" }), item({ id: "c" })],
      servers: [
        server({
          id: "s1",
          catalogId: "a",
          localInstallationStatus: "pending",
        }),
        server({ id: "s2", catalogId: "b" }),
        server({
          id: "s3",
          catalogId: "c",
          localInstallationStatus: "discovering-tools",
        }),
      ],
      deploymentStatuses: {
        s1: entry({ state: "pending" }),
        s2: entry({ state: "waking", message: "Waking (from idle)" }),
        s3: entry({ state: "not_created" }),
      },
      viewer: member,
    });
    expect(issues.size).toBe(0);
  });

  it("clears a recorded install failure when the pod is provably healthy", () => {
    // A sync error can be recorded against a row whose old pod still serves
    // every call: the running pod is proof the installation works, so there
    // is nothing to act on.
    const issues = computeMcpServerIssues({
      items: [item({ id: "a" }), item({ id: "b" })],
      servers: [
        server({
          id: "s1",
          catalogId: "a",
          localInstallationStatus: "error",
          localInstallationError: "failed to sync tools",
        }),
        server({
          id: "s2",
          catalogId: "b",
          localInstallationStatus: "error",
          localInstallationError: "failed to sync tools",
        }),
      ],
      deploymentStatuses: {
        s1: entry({ state: "running" }),
        s2: entry({ state: "hibernated" }),
      },
      viewer: member,
    });
    expect(issues.size).toBe(0);
  });

  it("collapses failed installs of a multi-tenant catalog into one Failed to start", () => {
    const issues = computeMcpServerIssues({
      items: [item({ id: "a", multitenant: true })],
      servers: [
        server({
          id: "s1",
          catalogId: "a",
          localInstallationStatus: "error",
          localInstallationError: "image pull failed",
        }),
        server({
          id: "s2",
          catalogId: "a",
          ownerId: OTHER,
          localInstallationStatus: "error",
          localInstallationError: "image pull failed",
        }),
      ],
      deploymentStatuses: {},
      viewer: member,
    });
    expect(issues.get("a")).toEqual([
      {
        kind: "failed-to-start",
        audience: "you",
        catalogId: "a",
        serverId: undefined,
        detail: "image pull failed",
        since: null,
        fingerprint: expect.stringMatching(/^v1:failed-to-start:/),
        muted: false,
        mutedReason: null,
      },
    ]);
  });

  it("raises nothing for a multi-tenant install the runtime has no entry for while the shared pod runs", () => {
    // A backend process that never loaded the newer install reports it "not
    // created", but it shares the pod the team install shows running.
    const issues = computeMcpServerIssues({
      items: [item({ id: "a", multitenant: true })],
      servers: [
        server({ id: "personal", catalogId: "a" }),
        server({
          id: "team",
          catalogId: "a",
          ownerId: OTHER,
          scope: "team",
          teamId: "t1",
        }),
      ],
      deploymentStatuses: {
        personal: entry({
          state: "not_created",
          message: "Deployment not created",
        }),
        team: entry({
          state: "running",
          podName: "mcp-mt-a-pod",
          deploymentName: "mcp-mt-a",
        }),
      },
      viewer: member,
    });
    expect(issues.size).toBe(0);
  });

  it("reports a multi-tenant deployment that no install has as missing, not crashing", () => {
    const issues = computeMcpServerIssues({
      items: [item({ id: "a", multitenant: true })],
      servers: [
        server({ id: "s1", catalogId: "a" }),
        server({ id: "s2", catalogId: "a", ownerId: OTHER }),
      ],
      deploymentStatuses: {
        s1: entry({ state: "not_created", message: "Deployment not created" }),
        s2: entry({ state: "not_created", message: "Deployment not created" }),
      },
      viewer: member,
    });
    const reported = issues.get("a") ?? [];
    expect(reported).toEqual([
      expect.objectContaining({
        kind: "not-running",
        noDeployment: true,
        detail: null,
      }),
    ]);
    expect(describeMcpServerIssue(reported[0]).what).toBe(
      "No pod is running for this server, although it installed successfully.",
    );
  });

  it("still describes a crashing pod as crashing", () => {
    const issues = computeMcpServerIssues({
      items: [item({ id: "a" })],
      servers: [server({ id: "s1", catalogId: "a" })],
      deploymentStatuses: {
        s1: entry({ state: "failed", error: "CrashLoopBackOff" }),
      },
      viewer: member,
    });
    const reported = issues.get("a") ?? [];
    expect(reported[0]).not.toHaveProperty("noDeployment");
    expect(describeMcpServerIssue(reported[0]).what).toBe(
      "The server keeps crashing after a successful install.",
    );
  });

  it("fingerprints shared install failures independently of sibling order", () => {
    const catalog = item({ id: "shared", multitenant: true });
    const first = server({
      id: "s1",
      catalogId: "shared",
      localInstallationStatus: "error",
      localInstallationError: "image pull failed",
    });
    const second = server({
      id: "s2",
      catalogId: "shared",
      localInstallationStatus: "error",
      localInstallationError: "container exited",
    });
    const fingerprint = (servers: InstalledServerForIssues[]) =>
      computeMcpServerIssues({
        items: [catalog],
        servers,
        deploymentStatuses: {},
        viewer: member,
      }).get("shared")?.[0]?.fingerprint;

    expect(fingerprint([first, second])).toBe(fingerprint([second, first]));
  });

  it("dedupes single-tenant failed installs by pod", () => {
    const issues = computeMcpServerIssues({
      items: [item({ id: "a" })],
      servers: [
        server({ id: "s1", catalogId: "a", localInstallationStatus: "error" }),
        server({ id: "s2", catalogId: "a", localInstallationStatus: "error" }),
        server({ id: "s3", catalogId: "a", localInstallationStatus: "error" }),
      ],
      deploymentStatuses: {
        s1: entry({ state: "failed", podName: "pod-1" }),
        s2: entry({ state: "failed", podName: "pod-1" }),
        s3: entry({ state: "failed", podName: "pod-2" }),
      },
      viewer: member,
    });
    expect(issues.get("a")?.map((i) => i.serverId)).toEqual(["s1", "s3"]);
  });

  it("maps runtime states: failed → Not running (once per deployment, with restarts), pending+error → Failed to start, a missing pod after a successful install → Not running", () => {
    const issues = computeMcpServerIssues({
      items: [item({ id: "a" }), item({ id: "b" }), item({ id: "c" })],
      servers: [
        server({ id: "s1", catalogId: "a" }),
        server({ id: "s2", catalogId: "a" }),
        server({ id: "s3", catalogId: "b" }),
        server({ id: "s4", catalogId: "c" }),
      ],
      deploymentStatuses: {
        s1: entry({
          state: "failed",
          deploymentName: "dep-a",
          error: "CrashLoopBackOff",
          restartCount: 4,
        }),
        s2: entry({ state: "failed", deploymentName: "dep-a", error: "x" }),
        s3: entry({
          state: "pending",
          error: "ImagePullBackOff: image not found",
        }),
        s4: entry({ state: "not_created", message: "Pod was deleted" }),
      },
      viewer: member,
    });
    expect(issues.get("a")).toEqual([
      expect.objectContaining({
        kind: "not-running",
        audience: "you",
        serverId: "s1",
        detail: "CrashLoopBackOff · 4 restarts",
      }),
    ]);
    expect(issues.get("b")?.[0]).toMatchObject({
      kind: "failed-to-start",
      detail: "ImagePullBackOff: image not found",
    });
    expect(issues.get("c")?.[0]).toMatchObject({
      kind: "not-running",
      detail: "Pod was deleted",
    });
  });

  it("reports a failed install once even when its pod also failed, and prefers the install error as the cause", () => {
    const issues = computeMcpServerIssues({
      items: [item({ id: "a" }), item({ id: "b" })],
      servers: [
        server({
          id: "s1",
          catalogId: "a",
          localInstallationStatus: "error",
          localInstallationError: "missing env var MCP_API_KEY",
        }),
        server({
          id: "s2",
          catalogId: "b",
          localInstallationStatus: "pending",
        }),
      ],
      deploymentStatuses: {
        s1: entry({ state: "failed", error: "CrashLoopBackOff" }),
        s2: entry({
          state: "failed",
          error: "CrashLoopBackOff",
          restartCount: 41,
        }),
      },
      viewer: member,
    });
    expect(issues.get("a")?.map((i) => i.kind)).toEqual(["failed-to-start"]);
    expect(issues.get("a")?.[0].detail).toBe("missing env var MCP_API_KEY");
    expect(issues.get("b")?.[0]).toMatchObject({
      kind: "failed-to-start",
      detail: "CrashLoopBackOff · 41 restarts",
    });
  });

  it("drops the runtime's 'Deployment <name> failed:' prefix from causes", () => {
    const issues = computeMcpServerIssues({
      items: [item({ id: "a" })],
      servers: [
        server({
          id: "s1",
          catalogId: "a",
          localInstallationStatus: "error",
          localInstallationError:
            "Deployment mcp-x-abc failed: CrashLoopBackOff - back-off 20s restarting failed container=mcp-server pod=mcp-x-abc-1_default(uid)",
        }),
      ],
      deploymentStatuses: {},
      viewer: member,
    });
    expect(issues.get("a")?.[0].detail).toBe(
      "CrashLoopBackOff - back-off 20s restarting failed",
    );
  });

  it("ignores runtime state for remote catalogs", () => {
    const issues = computeMcpServerIssues({
      items: [item({ id: "r", serverType: "remote" })],
      servers: [server({ id: "s1", catalogId: "r" })],
      deploymentStatuses: { s1: entry({ state: "failed" }) },
      viewer: member,
    });
    expect(issues.size).toBe(0);
  });

  it("reports a lapsed sign-in on the viewer's own connection as theirs to fix, with since", () => {
    const issues = computeMcpServerIssues({
      items: [item({ id: "r", serverType: "remote" })],
      servers: [
        server({
          id: "mine",
          catalogId: "r",
          oauthRefreshError: "refresh_failed",
          oauthRefreshErrorMessage: "invalid_grant",
          oauthRefreshFailedAt: "2026-08-18T10:00:00.000Z",
        }),
      ],
      deploymentStatuses: {},
      viewer: member,
    });
    expect(issues.get("r")).toEqual([
      expect.objectContaining({
        kind: "needs-reauth",
        audience: "you",
        onViewerConnection: true,
        serverId: "mine",
        detail: "invalid_grant",
        since: "2026-08-18T10:00:00.000Z",
      }),
    ]);
  });

  describe("when only a colleague's personal connection lost its sign-in", () => {
    const fleet = (viewer: IssueViewer) =>
      computeMcpServerIssues({
        items: [item({ id: "r", serverType: "remote" })],
        servers: [
          server({ id: "mine", catalogId: "r" }),
          server({
            id: "theirs",
            catalogId: "r",
            ownerId: OTHER,
            canUseCredential: false,
            oauthRefreshError: "no_refresh_token",
          }),
        ],
        deploymentStatuses: {},
        viewer,
      });

    it("raises nothing for a member, who can neither use nor fix it", () => {
      expect(fleet(member).has("r")).toBe(false);
    });

    // Only its owner can sign in to it again, so for an admin it is somebody
    // else's notification too.
    it("raises nothing for an admin either", () => {
      expect(fleet(admin).has("r")).toBe(false);
    });
  });

  describe("when team connections an admin may re-authenticate, but does not use, lost their sign-in", () => {
    const fleet = (teams: string[]) =>
      computeMcpServerIssues({
        items: [item({ id: "r", serverType: "remote" })],
        servers: teams.map((teamId) =>
          server({
            id: `conn-${teamId}`,
            catalogId: "r",
            ownerId: OTHER,
            scope: "team",
            teamId,
            canUseCredential: false,
            oauthRefreshError: "refresh_failed",
          }),
        ),
        deploymentStatuses: {},
        viewer: admin,
      }).get("r") ?? [];

    it("gives the admin a neutral count instead of telling them to sign in again", () => {
      const issues = fleet(["team-a"]);
      expect(issues).toEqual([
        expect.objectContaining({
          kind: "needs-reauth",
          audience: "others",
          onViewerConnection: false,
          serverId: "conn-team-a",
        }),
      ]);
      expect(describeOtherConnectionsReauth(issues)).toBe(
        "1 other connection needs re-authentication. Its owner has to sign in to the provider again; the connections list marks it.",
      );
    });

    it("counts several in one notice", () => {
      expect(
        describeOtherConnectionsReauth(fleet(["team-a", "team-b"])),
      ).toMatch(/^2 other connections need re-authentication\./);
    });
  });

  it("treats the team connection the viewer's calls fall back to as theirs", () => {
    const teamManager: IssueViewer = {
      ...member,
      canReauthenticate: (s) => s.ownerId === ME || s.teamId === "team-1",
    };
    const issues = computeMcpServerIssues({
      items: [item({ id: "r", serverType: "remote" })],
      servers: [
        server({
          id: "team-conn",
          catalogId: "r",
          ownerId: OTHER,
          scope: "team",
          teamId: "team-1",
          oauthRefreshError: "refresh_failed",
        }),
      ],
      deploymentStatuses: {},
      viewer: teamManager,
    });
    expect(issues.get("r")).toEqual([
      expect.objectContaining({ audience: "you", onViewerConnection: true }),
    ]);
  });

  it("does not blame the viewer for a broken team connection their own personal one overrides", () => {
    const issues = computeMcpServerIssues({
      items: [item({ id: "r", serverType: "remote" })],
      servers: [
        server({ id: "mine", catalogId: "r" }),
        server({
          id: "team-conn",
          catalogId: "r",
          ownerId: OTHER,
          scope: "team",
          teamId: "team-1",
          oauthRefreshError: "refresh_failed",
        }),
      ],
      deploymentStatuses: {},
      viewer: admin,
    });
    expect(issues.get("r")).toEqual([
      expect.objectContaining({
        audience: "others",
        onViewerConnection: false,
      }),
    ]);
  });

  it("still shows a member their own broken connection when only someone else can fix it", () => {
    // An org-wide connection the member's calls use, which only its managers
    // can re-authenticate: the member's tools fail, so it is not hidden.
    const issues = computeMcpServerIssues({
      items: [item({ id: "r", serverType: "remote" })],
      servers: [
        server({
          id: "org-conn",
          catalogId: "r",
          ownerId: OTHER,
          scope: "org",
          oauthRefreshError: "refresh_failed",
        }),
      ],
      deploymentStatuses: {},
      viewer: member,
    });
    const reported = issues.get("r") ?? [];
    expect(reported).toEqual([
      expect.objectContaining({ audience: "others", onViewerConnection: true }),
    ]);
    expect(describeOtherConnectionsReauth(reported)).toBeNull();
  });

  it("follows a catalog-pinned connection, which serves every caller", () => {
    const issues = computeMcpServerIssues({
      items: [
        item({
          id: "r",
          serverType: "remote",
          dynamicConnectionMcpServerId: "service",
        }),
      ],
      servers: [
        server({ id: "mine", catalogId: "r" }),
        server({
          id: "service",
          catalogId: "r",
          ownerId: OTHER,
          scope: "org",
          oauthRefreshError: "refresh_failed",
        }),
      ],
      deploymentStatuses: {},
      viewer: admin,
    });
    expect(issues.get("r")).toEqual([
      expect.objectContaining({ audience: "you", onViewerConnection: true }),
    ]);
  });

  // The default list leaves such an item out, so the count and the Action
  // required list must too, even for a connection the admin may renew. The
  // row itself, opened through Admin access, still says what is wrong.
  it("counts and ranks nothing on an item reached only through Admin access", () => {
    const issues = computeMcpServerIssues({
      items: [
        item({ id: "r", serverType: "remote", adminAccessOnly: true }),
        item({ id: "l", adminAccessOnly: true }),
      ],
      servers: [
        server({
          id: "org-conn",
          catalogId: "r",
          ownerId: OTHER,
          scope: "org",
          oauthRefreshError: "refresh_failed",
        }),
        server({
          id: "failed",
          catalogId: "l",
          ownerId: OTHER,
          localInstallationStatus: "error",
        }),
      ],
      deploymentStatuses: {},
      viewer: admin,
    });

    expect(issues.get("r")).toEqual([
      expect.objectContaining({
        kind: "needs-reauth",
        audience: "you",
        adminAccessOnly: true,
      }),
    ]);
    expect(statusIssueOf(issues.get("l"))).toEqual(
      expect.objectContaining({ kind: "failed-to-start" }),
    );
    for (const audience of ["you", "others", "muted"] as const) {
      expect(attentionCatalogIds(issues, { audience })).toEqual([]);
    }
    expect(attentionSortRank(issues.get("r"))).toBe(2);
    expect(attentionRankTiers(issues)).toEqual([[]]);
  });

  // The admin's own sign-in or install is theirs to fix wherever the item
  // sits: their tool calls fail through it. It counts and ranks, and only it:
  // an org connection next to it on the same item still does not.
  it("counts the admin's own connection and install on an item reached only through Admin access", () => {
    const issues = computeMcpServerIssues({
      items: [
        item({ id: "r", serverType: "remote", adminAccessOnly: true }),
        item({ id: "l", adminAccessOnly: true }),
        item({ id: "org-only", serverType: "remote", adminAccessOnly: true }),
      ],
      servers: [
        server({
          id: "my-conn",
          catalogId: "r",
          oauthRefreshError: "refresh_failed",
        }),
        server({
          id: "my-install",
          catalogId: "l",
          localInstallationStatus: "error",
        }),
        server({
          id: "org-conn",
          catalogId: "org-only",
          ownerId: OTHER,
          scope: "org",
          oauthRefreshError: "refresh_failed",
        }),
      ],
      deploymentStatuses: {},
      viewer: admin,
    });

    expect(issues.get("r")).toEqual([
      expect.objectContaining({
        audience: "you",
        adminAccessOnly: true,
        viewerOwned: true,
      }),
    ]);
    expect(attentionCatalogIds(issues, { audience: "you" })).toEqual([
      "r",
      "l",
    ]);
    expect(attentionKindCounts(issues, { audience: "you" })).toEqual([
      { kind: "failed-to-start", count: 1 },
      { kind: "needs-reauth", count: 1 },
    ]);
    expect(attentionRankTiers(issues)).toEqual([["l", "r"]]);
  });
});

describe("facets", () => {
  /**
   * The fleet every count on the registry is taken over: one server the viewer
   * must fix, one owned by another actor, one item broken in two different
   * people's directions at once, and the built-in Archestra entry that no
   * surface may ever list.
   */
  const mixedFleet = () =>
    computeMcpServerIssues({
      items: [
        item({ id: "mine" }),
        item({ id: "theirs", serverType: "remote" }),
        item({ id: "both" }),
        item({ id: "healthy" }),
        item({ id: ARCHESTRA_MCP_CATALOG_ID }),
      ],
      servers: [
        server({
          id: "s-mine",
          catalogId: "mine",
          localInstallationStatus: "error",
        }),
        // A team connection the viewer's calls use but only its managers can
        // re-authenticate.
        server({
          id: "s-theirs",
          catalogId: "theirs",
          ownerId: OTHER,
          scope: "team",
          teamId: "team-1",
          oauthRefreshError: "refresh_failed",
        }),
        // One connection of "both" is the viewer's to re-authenticate and one
        // is a colleague's failed install: the item belongs to "you" only.
        server({
          id: "s-both-mine",
          catalogId: "both",
          oauthRefreshError: "refresh_failed",
        }),
        server({
          id: "s-both-theirs",
          catalogId: "both",
          ownerId: OTHER,
          scope: "team",
          teamId: "team-1",
          localInstallationStatus: "error",
        }),
        server({ id: "s-healthy", catalogId: "healthy" }),
        server({
          id: "s-archestra",
          catalogId: ARCHESTRA_MCP_CATALOG_ID,
          localInstallationStatus: "error",
        }),
      ],
      deploymentStatuses: {},
      viewer: member,
    });

  it("lists the items the viewer has to act on, and only those", () => {
    expect(attentionCatalogIds(mixedFleet(), { audience: "you" })).toEqual([
      "mine",
      "both",
    ]);
    expect(attentionCatalogIds(mixedFleet(), { audience: "others" })).toEqual([
      "theirs",
    ]);
  });

  it("breaks a facet's items down by issue kind, counting only that facet", () => {
    expect(attentionKindCounts(mixedFleet(), { audience: "you" })).toEqual([
      { kind: "failed-to-start", count: 1 },
      { kind: "needs-reauth", count: 1 },
    ]);
    expect(attentionKindCounts(mixedFleet(), { audience: "others" })).toEqual([
      { kind: "needs-reauth", count: 1 },
    ]);
  });

  it("ranks only items the viewer can act on", () => {
    const issues = mixedFleet();

    expect(attentionSortRank(issues.get("mine"))).toBe(0);
    expect(attentionSortRank(issues.get("theirs"))).toBe(2);
    expect(attentionSortRank(issues.get("healthy"))).toBe(2);
    // One tier, the viewer's own; everything else follows unranked.
    const tiers = attentionRankTiers(issues);
    expect(tiers).toHaveLength(1);
    expect(tiers[0]).toEqual(expect.arrayContaining(["both", "mine"]));
    expect(tiers[0]).not.toContain("theirs");
  });

  describe("the issue an item's status shows", () => {
    // The team connection was created first, so its lapsed sign-in comes
    // first among the item's same-kind issues.
    const bothLapsed = () =>
      computeMcpServerIssues({
        items: [item({ id: "r", serverType: "remote" })],
        servers: [
          server({
            id: "theirs",
            catalogId: "r",
            ownerId: OTHER,
            scope: "team",
            teamId: "team-1",
            canUseCredential: false,
            oauthRefreshError: "refresh_failed",
          }),
          server({
            id: "mine",
            catalogId: "r",
            oauthRefreshError: "refresh_failed",
          }),
        ],
        deploymentStatuses: {},
        viewer: admin,
      }).get("r");

    it("is the viewer's own when their sign-in and a team connection's both lapsed", () => {
      const issues = bothLapsed();
      expect(issues?.[0]).toEqual(
        expect.objectContaining({ audience: "others", serverId: "theirs" }),
      );

      expect(statusIssueOf(issues)).toEqual(
        expect.objectContaining({
          kind: "needs-reauth",
          audience: "you",
          serverId: "mine",
        }),
      );
    });

    it("is somebody else's when nothing on the item is the viewer's", () => {
      expect(statusIssueOf(mixedFleet().get("theirs"))).toEqual(
        expect.objectContaining({ audience: "others", serverId: "s-theirs" }),
      );
    });

    it("is the dismissed alert when that is all the item has", () => {
      const issues = computeMcpServerIssues({
        items: [item({ id: "r", serverType: "remote" })],
        servers: [
          server({
            id: "s1",
            catalogId: "r",
            oauthRefreshError: "refresh_failed",
            alertMutes: [reauthMute({ catalogId: "r", serverId: "s1" })],
          }),
        ],
        deploymentStatuses: {},
        viewer: member,
      });

      expect(statusIssueOf(issues.get("r"))).toEqual(
        expect.objectContaining({ kind: "needs-reauth", muted: true }),
      );
      expect(statusIssueOf(issues.get("healthy"))).toBeNull();
    });
  });

  /**
   * Why every surface has to be handed the live deployment feed. Runtime
   * faults exist only for a caller holding the statuses, so two callers over
   * one fleet disagree the moment one of them leaves them out — which is
   * exactly how the sidebar badge came to read "0" beside a list reading "1".
   */
  it("sees a crash-looping pod only when it is given the deployment statuses", () => {
    const fleet = (
      deploymentStatuses: Record<string, McpDeploymentStatusEntry>,
    ) =>
      computeMcpServerIssues({
        items: [item({ id: "crashy" })],
        servers: [server({ id: "s-crashy", catalogId: "crashy" })],
        deploymentStatuses,
        viewer: member,
      });

    const withFeed = attentionCatalogIds(
      fleet({ "s-crashy": entry({ state: "failed" }) }),
      { audience: "you" },
    );
    const withoutFeed = attentionCatalogIds(fleet({}), { audience: "you" });

    expect(withFeed).toEqual(["crashy"]);
    expect(withoutFeed).toEqual([]);
  });

  it("never lists the built-in Archestra entry, however broken it looks", () => {
    const issues = mixedFleet();
    expect(issues.has(ARCHESTRA_MCP_CATALOG_ID)).toBe(true);
    expect([
      ...attentionCatalogIds(issues, { audience: "you" }),
      ...attentionCatalogIds(issues, { audience: "others" }),
      ...attentionCatalogIds(issues, { audience: "muted" }),
    ]).not.toContain(ARCHESTRA_MCP_CATALOG_ID);
  });

  it("puts an item with faults in two buckets in yours only, once", () => {
    const issues = mixedFleet();
    expect(attentionCatalogIds(issues, { audience: "you" })).toEqual([
      "mine",
      "both",
    ]);
    expect(attentionCatalogIds(issues, { audience: "others" })).not.toContain(
      "both",
    );
    expect(bucketOf(issues.get("both") ?? [])).toBe("you");
  });

  it("takes a dismissed alert out of both counts and lists it under Dismissed", () => {
    const issues = computeMcpServerIssues({
      items: [item({ id: "r", serverType: "remote" })],
      servers: [
        server({
          id: "s1",
          catalogId: "r",
          oauthRefreshError: "refresh_failed",
          alertMutes: [reauthMute({ catalogId: "r", serverId: "s1" })],
        }),
      ],
      deploymentStatuses: {},
      viewer: member,
    });

    expect(attentionCatalogIds(issues, { audience: "you" })).toEqual([]);
    expect(attentionCatalogIds(issues, { audience: "others" })).toEqual([]);
    expect(attentionCatalogIds(issues, { audience: "muted" })).toEqual(["r"]);
    expect(attentionSortRank(issues.get("r"))).toBe(2);
    // Still visible, still explained, and it carries the note the viewer gave
    // for it: muting hides the count, not the state or the reason for it.
    expect(facetIssues(issues.get("r") ?? [], "muted")).toEqual([
      expect.objectContaining({
        kind: "needs-reauth",
        muted: true,
        mutedReason: "Owner is on leave",
      }),
    ]);
  });

  it("keeps an item counted when only one of its two alerts is muted", () => {
    const issues = computeMcpServerIssues({
      items: [item({ id: "a" })],
      servers: [
        server({
          id: "s1",
          catalogId: "a",
          oauthRefreshError: "refresh_failed",
          alertMutes: [reauthMute({ catalogId: "a", serverId: "s1" })],
          localInstallationStatus: "error",
          localInstallationError: "image pull failed",
        }),
      ],
      deploymentStatuses: {},
      viewer: member,
    });

    expect(attentionCatalogIds(issues, { audience: "you" })).toEqual(["a"]);
    expect(attentionCatalogIds(issues, { audience: "muted" })).toEqual(["a"]);
    expect(
      facetIssues(issues.get("a") ?? [], "you").map((i) => i.kind),
    ).toEqual(["failed-to-start"]);
  });

  it("applies a catalog-level dismissal only to the matching failure episode", () => {
    const baseItem = item({ id: "shared", multitenant: true });
    const failingServers = (error: string, alertMutes = [] as never[]) => [
      server({
        id: "s1",
        catalogId: "shared",
        localInstallationStatus: "error",
        localInstallationError: error,
        alertMutes,
      }),
    ];
    const firstPass = computeMcpServerIssues({
      items: [baseItem],
      servers: failingServers("image pull failed"),
      deploymentStatuses: {},
      viewer: admin,
    });
    const fingerprint = firstPass.get("shared")?.[0]?.fingerprint;
    expect(fingerprint).toBeTruthy();

    const dismissal = {
      catalogId: "shared",
      mcpServerId: null,
      issueKind: "failed-to-start" as const,
      issueFingerprint: fingerprint as string,
      reason: "Maintenance window next week",
      mutedAt: "2026-08-02T00:00:00.000Z",
    };
    const dismissed = computeMcpServerIssues({
      items: [{ ...baseItem, alertMutes: [dismissal] }],
      servers: failingServers("image pull failed"),
      deploymentStatuses: {},
      viewer: admin,
    });
    expect(dismissed.get("shared")?.[0]).toMatchObject({
      muted: true,
      mutedReason: "Maintenance window next week",
    });

    // A different failure is a different episode: the old dismissal must not
    // silence it.
    const laterEpisode = computeMcpServerIssues({
      items: [{ ...baseItem, alertMutes: [dismissal] }],
      servers: failingServers("container exited with code 1"),
      deploymentStatuses: {},
      viewer: admin,
    });
    expect(laterEpisode.get("shared")?.[0]?.muted).toBe(false);
  });
});

describe("canFixInstall", () => {
  it("lets an installs admin repair a connection they do not own", () => {
    const theirs = server({ id: "s1", catalogId: "a", ownerId: OTHER });
    expect(canFixInstall({ server: theirs, viewer: member })).toBe(false);
    expect(canFixInstall({ server: theirs, viewer: admin })).toBe(true);
    expect(
      canFixInstall({
        server: server({ id: "s2", catalogId: "a" }),
        viewer: member,
      }),
    ).toBe(true);
  });
});

describe("canReinstallInstall", () => {
  const personal = (
    ownerId: string,
    reinstallReason: "new-input" | "restart",
  ) => ({ ownerId, scope: "personal", teamId: null, reinstallReason }) as const;

  it("leaves a personal install that owes new values to its owner", () => {
    expect(
      canReinstallInstall({
        server: personal(OTHER, "new-input"),
        viewer: admin,
      }),
    ).toBe(false);
    expect(
      canReinstallInstall({
        server: personal(ME, "new-input"),
        viewer: member,
      }),
    ).toBe(true);
  });

  it("lets an installs admin restart others' installs and fix team ones", () => {
    expect(
      canReinstallInstall({
        server: personal(OTHER, "restart"),
        viewer: admin,
      }),
    ).toBe(true);
    expect(
      canReinstallInstall({
        server: {
          ownerId: OTHER,
          scope: "team",
          teamId: "team-1",
          reinstallReason: "new-input",
        },
        viewer: admin,
      }),
    ).toBe(true);
  });
});

describe("withSharedMultitenantStatuses", () => {
  it("gives installs without an entry the shared deployment's entry, preferring a running one", () => {
    const running = entry({ state: "running", podName: "mcp-mt-pod" });
    const statuses = withSharedMultitenantStatuses({
      serverIds: ["missing", "cold", "stale", "live"],
      deploymentStatuses: {
        cold: entry({ state: "not_created" }),
        stale: entry({ state: "failed", podName: "mcp-mt-pod" }),
        live: running,
      },
    });
    expect(statuses.missing).toBe(running);
    expect(statuses.cold).toBe(running);
    expect(statuses.stale.state).toBe("failed");
  });

  it("leaves every entry as reported when no install has a deployment", () => {
    const deploymentStatuses = { s1: entry({ state: "not_created" }) };
    expect(
      withSharedMultitenantStatuses({
        serverIds: ["s1", "s2"],
        deploymentStatuses,
      }),
    ).toBe(deploymentStatuses);
  });
});
