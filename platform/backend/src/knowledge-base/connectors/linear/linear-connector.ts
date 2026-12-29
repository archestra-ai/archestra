import { LinearClient } from "@linear/sdk";
import type {
  ConnectorCredentials,
  ConnectorDocument,
  ConnectorItemFailure,
  ConnectorSyncBatch,
  GroupMembershipYield,
  GroupMemberYield,
  LinearCheckpoint,
  LinearConfig,
  PermissionSnapshotYield,
  PermissionSyncParams,
  ReadIngestedDocuments,
  UpstreamListing,
} from "@/types";
import { LinearConfigSchema } from "@/types";
import { BaseConnector, extractErrorMessage } from "../base-connector";

const DEFAULT_LINEAR_API_URL = "https://api.linear.app";

/** Clock skew buffer when lower bound comes from a normalized `lastSyncedAt` only. */
const INCREMENTAL_SAFETY_BUFFER_MS = 5 * 60 * 1000;

const ISSUES_QUERY = `
  query LinearIssues($first: Int!, $after: String, $filter: IssueFilter) {
    issues(first: $first, after: $after, filter: $filter, orderBy: updatedAt) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        identifier
        title
        description
        url
        updatedAt
        state {
          name
        }
        team {
          key
          name
        }
        project {
          id
          name
        }
        labels {
          nodes {
            name
          }
        }
        comments(first: 50) {
          pageInfo {
            hasNextPage
          }
          nodes {
            body
            createdAt
            user {
              name
            }
          }
        }
      }
    }
  }
`;

const ISSUES_QUERY_NO_COMMENTS = `
  query LinearIssues($first: Int!, $after: String, $filter: IssueFilter) {
    issues(first: $first, after: $after, filter: $filter, orderBy: updatedAt) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        identifier
        title
        description
        url
        updatedAt
        state {
          name
        }
        team {
          key
          name
        }
        project {
          id
          name
        }
        labels {
          nodes {
            name
          }
        }
      }
    }
  }
`;

const PROJECTS_QUERY = `
  query LinearProjects($first: Int!, $after: String, $filter: ProjectFilter) {
    projects(first: $first, after: $after, filter: $filter, orderBy: updatedAt) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        name
        description
        content
        url
        updatedAt
        state
        projectUpdates(first: 15) {
          pageInfo {
            hasNextPage
          }
          nodes {
            body
            createdAt
            url
            user {
              name
            }
          }
        }
      }
    }
  }
`;

const CYCLES_QUERY = `
  query LinearCycles($first: Int!, $after: String, $filter: CycleFilter) {
    cycles(first: $first, after: $after, filter: $filter, orderBy: updatedAt) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        name
        description
        number
        updatedAt
        startsAt
        endsAt
        completedAt
        isActive
        team {
          key
          name
        }
      }
    }
  }
`;

// ===== Id listings, for finding deleted items =====

const ID_PAGE_SIZE = 250;

const ISSUE_IDS_QUERY = `
  query LinearIssueIds($first: Int!, $after: String, $filter: IssueFilter) {
    items: issues(first: $first, after: $after, filter: $filter, includeArchived: true) {
      pageInfo { hasNextPage endCursor }
      nodes { id trashed }
    }
  }
`;

const PROJECT_IDS_QUERY = `
  query LinearProjectIds($first: Int!, $after: String, $filter: ProjectFilter) {
    items: projects(first: $first, after: $after, filter: $filter, includeArchived: true) {
      pageInfo { hasNextPage endCursor }
      nodes { id trashed }
    }
  }
`;

// Cycles have no trash: one a person removed is archived.
const CYCLE_IDS_QUERY = `
  query LinearCycleIds($first: Int!, $after: String, $filter: CycleFilter) {
    items: cycles(first: $first, after: $after, filter: $filter, includeArchived: true) {
      pageInfo { hasNextPage endCursor }
      nodes { id archivedAt autoArchivedAt }
    }
  }
`;

interface LinearIdsQueryData {
  items: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: {
      id: string;
      trashed?: boolean | null;
      archivedAt?: string | null;
      autoArchivedAt?: string | null;
    }[];
  };
}

function projectSourceId(id: string): string {
  return `linear-project-${id}`;
}

function cycleSourceId(id: string): string {
  return `linear-cycle-${id}`;
}

// ===== Permission-sync queries =====

const PERMISSION_READBACK_PAGE_SIZE = 1000;
const PERMISSION_TEAMS_PAGE_SIZE = 50;
const PERMISSION_MEMBERS_PAGE_SIZE = 100;
const PERMISSION_PROJECTS_CHUNK_SIZE = 50;

const PERMISSION_ORGANIZATION_QUERY = `
  query LinearPermissionOrganization {
    organization {
      id
      name
    }
  }
`;

const PERMISSION_TEAMS_QUERY = `
  query LinearPermissionTeams($first: Int!, $after: String) {
    teams(first: $first, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        key
        name
        private
      }
    }
  }
`;

const PERMISSION_TEAM_MEMBERS_QUERY = `
  query LinearPermissionTeamMembers($teamId: String!, $first: Int!, $after: String) {
    team(id: $teamId) {
      members(first: $first, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          name
          email
          active
          guest
          app
        }
      }
    }
  }
`;

const PERMISSION_WORKSPACE_USERS_QUERY = `
  query LinearPermissionUsers($first: Int!, $after: String) {
    users(first: $first, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        name
        email
        active
        guest
        app
      }
    }
  }
`;

const PERMISSION_PROJECT_AUDIENCES_QUERY = `
  query LinearPermissionProjectAudiences($first: Int!, $filter: ProjectFilter) {
    projects(first: $first, filter: $filter) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        teams(first: 50) {
          pageInfo {
            hasNextPage
          }
          nodes {
            id
          }
        }
        members(first: 100) {
          pageInfo {
            hasNextPage
          }
          nodes {
            id
            email
            active
            app
          }
        }
      }
    }
  }
`;

type LinearSyncPhase = "issues" | "projects" | "cycles";
type LinearPageInfo = { hasNextPage: boolean; endCursor: string | null };
type LinearLabelNode = { name?: string };
type LinearIssueCommentNode = {
  body?: string;
  createdAt?: string;
  user?: { name?: string };
};
type LinearIssueNode = {
  id: string;
  identifier?: string;
  title?: string;
  description?: string;
  url?: string;
  updatedAt?: string;
  state?: { name?: string };
  team?: { key?: string; name?: string };
  project?: { id?: string; name?: string } | null;
  labels?: { nodes?: LinearLabelNode[] };
  comments?: { pageInfo?: LinearPageInfo; nodes?: LinearIssueCommentNode[] };
};
type LinearProjectUpdateNode = {
  body?: string;
  createdAt?: string;
  url?: string;
  user?: { name?: string };
};
type LinearProjectNode = {
  id: string;
  name?: string;
  description?: string;
  content?: string;
  url?: string;
  updatedAt?: string;
  state?: string;
  projectUpdates?: {
    pageInfo?: LinearPageInfo;
    nodes?: LinearProjectUpdateNode[];
  };
};
type LinearCycleNode = {
  id: string;
  name?: string;
  description?: string;
  number?: number;
  updatedAt?: string;
  startsAt?: string;
  endsAt?: string;
  completedAt?: string;
  isActive?: boolean;
  team?: { key?: string; name?: string };
};
type LinearIssuesQueryData = {
  issues?: { pageInfo?: LinearPageInfo; nodes?: LinearIssueNode[] };
};
type LinearProjectsQueryData = {
  projects?: { pageInfo?: LinearPageInfo; nodes?: LinearProjectNode[] };
};
type LinearCyclesQueryData = {
  cycles?: { pageInfo?: LinearPageInfo; nodes?: LinearCycleNode[] };
};
type LinearPermissionTeamNode = {
  id: string;
  key?: string;
  name?: string;
  private?: boolean;
};
type LinearPermissionUserNode = {
  id: string;
  name?: string;
  email?: string | null;
  active?: boolean;
  guest?: boolean;
  app?: boolean;
};
type LinearOrganizationQueryData = {
  organization?: { id?: string; name?: string } | null;
};
type LinearTeamsQueryData = {
  teams?: { pageInfo?: LinearPageInfo; nodes?: LinearPermissionTeamNode[] };
};
type LinearTeamMembersQueryData = {
  team?: {
    members?: { pageInfo?: LinearPageInfo; nodes?: LinearPermissionUserNode[] };
  } | null;
};
type LinearUsersQueryData = {
  users?: { pageInfo?: LinearPageInfo; nodes?: LinearPermissionUserNode[] };
};
type LinearProjectAudienceNode = {
  id: string;
  teams?: { pageInfo?: LinearPageInfo; nodes?: Array<{ id?: string }> };
  members?: { pageInfo?: LinearPageInfo; nodes?: LinearPermissionUserNode[] };
};
type LinearProjectAudiencesQueryData = {
  projects?: {
    pageInfo?: LinearPageInfo;
    nodes?: LinearProjectAudienceNode[];
  };
};

export class LinearConnector extends BaseConnector {
  type = "linear" as const;
  supportsPermissionSync = true;

  async validateConfig(
    config: Record<string, unknown>,
  ): Promise<{ valid: boolean; error?: string }> {
    const parsed = parseLinearConfig(config);
    if (!parsed) {
      return {
        valid: false,
        error:
          "Invalid Linear configuration: linearApiUrl (string) is required",
      };
    }

    if (!/^https?:\/\/.+/.test(parsed.linearApiUrl)) {
      return {
        valid: false,
        error: "linearApiUrl must be a valid HTTP(S) URL",
      };
    }

    return { valid: true };
  }

  async testConnection(params: {
    config: Record<string, unknown>;
    credentials: ConnectorCredentials;
  }): Promise<{ success: boolean; error?: string }> {
    const parsed = parseLinearConfig(params.config);
    if (!parsed) {
      return { success: false, error: "Invalid Linear configuration" };
    }

    try {
      const client = createLinearClient(
        params.credentials.apiToken,
        parsed.linearApiUrl,
      );

      const viewer = await client.viewer;
      if (!viewer?.id) {
        return {
          success: false,
          error: "Connection failed: unable to resolve viewer from Linear API",
        };
      }

      return { success: true };
    } catch (error) {
      const message = extractErrorMessage(error);
      this.log.error({ error: message }, "Linear connection test failed");
      return { success: false, error: `Connection failed: ${message}` };
    }
  }

  async estimateTotalItems(params: {
    config: Record<string, unknown>;
    credentials: ConnectorCredentials;
    checkpoint: Record<string, unknown> | null;
  }): Promise<number | null> {
    const parsed = parseLinearConfig(params.config);
    if (!parsed) return null;
    // Linear GraphQL schemas differ across workspaces and may not expose a
    // stable count field on issue connections/search. Returning null avoids
    // noisy run-level warnings while sync continues normally.
    void params.credentials;
    void params.checkpoint;
    return null;
  }

  async *listUpstream(params: {
    config: Record<string, unknown>;
    credentials: ConnectorCredentials;
  }): AsyncGenerator<UpstreamListing> {
    const config = parseLinearConfig(params.config);
    if (!config) throw new Error("Invalid Linear configuration");
    const client = createLinearClient(
      params.credentials.apiToken,
      config.linearApiUrl,
    );
    const kinds = [
      {
        kind: "issue",
        query: ISSUE_IDS_QUERY,
        filter: buildIssueFilterForSweep({ config }),
        toSourceId: (id: string) => id,
      },
      ...(config.includeProjects === true
        ? [
            {
              kind: "project",
              query: PROJECT_IDS_QUERY,
              filter: buildProjectFilterForSweep({ config }),
              toSourceId: projectSourceId,
            },
          ]
        : []),
      ...(config.includeCycles === true
        ? [
            {
              kind: "cycle",
              query: CYCLE_IDS_QUERY,
              filter: buildCycleFilterForSweep({ config }),
              toSourceId: cycleSourceId,
            },
          ]
        : []),
    ];

    for (const { kind, query, filter, toSourceId } of kinds) {
      const sourceIds: string[] = [];
      let after: string | null = null;
      do {
        await this.rateLimit();
        const { items }: LinearIdsQueryData =
          await linearRawRequest<LinearIdsQueryData>(client, query, {
            first: ID_PAGE_SIZE,
            after,
            ...(filter ? { filter } : {}),
          });
        for (const node of items.nodes) {
          // Linear archives finished work on its own, which is not a deletion.
          const deleted =
            node.trashed || (node.archivedAt && !node.autoArchivedAt);
          if (!deleted) sourceIds.push(toSourceId(node.id));
        }
        after = items.pageInfo.hasNextPage ? items.pageInfo.endCursor : null;
      } while (after);
      yield { metadataFilter: { kind }, sourceIds };
    }
  }

  async *sync(params: {
    config: Record<string, unknown>;
    credentials: ConnectorCredentials;
    checkpoint: Record<string, unknown> | null;
    startTime?: Date;
    endTime?: Date;
  }): AsyncGenerator<ConnectorSyncBatch> {
    const parsed = parseLinearConfig(params.config);
    if (!parsed) {
      throw new Error("Invalid Linear configuration");
    }

    let cp: LinearCheckpoint = {
      type: "linear",
      ...(params.checkpoint as LinearCheckpoint | null),
    };

    // Capture the lastSyncedAt value from the start of this run before any
    // phase advances it. Projects and cycles use this as their fallback lower
    // bound so that they are not inadvertently anchored to the watermark that
    // the issues phase writes during the current run.
    const initialLastSyncedAt = cp.lastSyncedAt;

    const includeProjects = parsed.includeProjects === true;
    const includeCycles = parsed.includeCycles === true;

    // Determine the starting phase while applying current feature-flag state.
    // This must be done once here and re-applied after each phase completes so
    // that a checkpoint left at "projects" while includeProjects is now off
    // does not permanently block subsequent phases.
    let phase: LinearSyncPhase = applyFeatureFlags(
      cp.linearSyncPhase ?? "issues",
      includeProjects,
      includeCycles,
    );

    if (phase === "issues") {
      yield* this.syncIssuesPhase({
        config: parsed,
        credentials: params.credentials,
        initialLastSyncedAt,
        getCheckpoint: () => cp,
        setCheckpoint: (next) => {
          cp = next;
        },
      });
      // Re-derive phase from the updated checkpoint, then re-apply feature flags.
      phase = applyFeatureFlags(
        cp.linearSyncPhase ?? "issues",
        includeProjects,
        includeCycles,
      );
    }

    if (phase === "projects") {
      yield* this.syncProjectsPhase({
        config: parsed,
        credentials: params.credentials,
        initialLastSyncedAt,
        getCheckpoint: () => cp,
        setCheckpoint: (next) => {
          cp = next;
        },
      });
      // Re-derive phase from the updated checkpoint, then re-apply feature flags.
      phase = applyFeatureFlags(
        cp.linearSyncPhase ?? phase,
        includeProjects,
        includeCycles,
      );
    }

    if (phase === "cycles") {
      yield* this.syncCyclesPhase({
        config: parsed,
        credentials: params.credentials,
        initialLastSyncedAt,
        getCheckpoint: () => cp,
        setCheckpoint: (next) => {
          cp = next;
        },
      });
    }
  }

  /**
   * Linear's GraphQL API reports real access boundaries, so this projection
   * is faithful rather than declared: the TEAM is Linear's ACL unit. Issues
   * and cycles belong to exactly one team; a PUBLIC team is readable by every
   * non-guest workspace member, while a PRIVATE team is readable only by its
   * explicit members (guests included). A project is readable by the members
   * of any of its teams plus the users explicitly listed on the project.
   *
   * Containers: `team:<teamKey>` per team visible to the API key (issues and
   * cycles are assigned via read-back on the `teamKey` metadata both kinds
   * already carry) and `project:<projectId>` per ingested project document
   * (discovered from read-back; audiences batch-resolved in one query).
   * Audiences reference the groups rostered by `syncGroups`: one group per
   * team plus the synthetic workspace-members group for public teams. A doc
   * whose team or project no longer resolves fails closed (empty audience,
   * or the pass's unassigned sweep).
   *
   * The API key sees exactly what its owning user can see, so a private team
   * outside that user's membership neither syncs content nor leaks audience.
   * Sharing changes bump no queryable watermark, so there is no cheap probe:
   * every scheduled pass is a full pass.
   */
  async *syncPermissionSnapshot(
    params: PermissionSyncParams,
  ): AsyncGenerator<PermissionSnapshotYield> {
    const parsed = parseLinearConfig(params.config);
    if (!parsed) {
      throw new Error("Invalid Linear configuration");
    }
    const client = createLinearClient(
      params.credentials.apiToken,
      parsed.linearApiUrl,
    );

    const organization = await this.fetchOrganization(client);
    const teams = await this.fetchAllTeams(client);
    const teamsById = new Map(teams.map((team) => [team.id, team]));

    const projectDocs = await collectProjectDocs(params.readIngestedDocuments);
    const projectAudiences = await this.fetchProjectAudiences(client, [
      ...projectDocs.keys(),
    ]);

    const teamsByContainerKey = new Map<string, LinearPermissionTeamNode>();
    for (const team of teams) {
      if (team.key) teamsByContainerKey.set(teamContainerKey(team.key), team);
    }
    const projectIdsByContainerKey = new Map<string, string>();
    for (const projectId of projectDocs.keys()) {
      projectIdsByContainerKey.set(projectContainerKey(projectId), projectId);
    }

    const containerKeys = [
      ...teamsByContainerKey.keys(),
      ...projectIdsByContainerKey.keys(),
    ].sort();

    for (const containerKey of containerKeys) {
      if (params.scope && !params.scope.containerKeys.includes(containerKey)) {
        continue;
      }
      if (params.cursor && containerKey < params.cursor) continue;

      const projectId = projectIdsByContainerKey.get(containerKey);
      if (projectId) {
        yield* this.emitProjectContainer({
          containerKey,
          audience: projectAudiences.get(projectId),
          docIds: projectDocs.get(projectId) ?? [],
          teamsById,
          organizationId: organization.id,
        });
        continue;
      }

      const team = teamsByContainerKey.get(containerKey);
      if (team) {
        yield* this.emitTeamContainer({
          containerKey,
          team,
          organizationId: organization.id,
          readIngestedDocuments: params.readIngestedDocuments,
        });
      }
    }
  }

  /**
   * One group per Linear team plus the synthetic workspace-members group
   * (every active non-guest user — the baseline audience of public teams).
   * Group ids embed globally-unique Linear UUIDs, so two Linear connectors
   * can never collide on a group token. Suspended users are omitted (they
   * cannot sign in to Linear), guests appear only in the rosters of teams
   * they were invited to, and integration users carry accountType "app" so
   * admin stats separate them from unresolvable humans. A mid-pagination
   * failure throws instead of yielding a partial roster: a group yield is an
   * authoritative complete membership, and a truncated one would revoke
   * every member in the unfetched tail.
   */
  async *syncGroups(
    params: PermissionSyncParams,
  ): AsyncGenerator<GroupMembershipYield> {
    const parsed = parseLinearConfig(params.config);
    if (!parsed) {
      throw new Error("Invalid Linear configuration");
    }
    const client = createLinearClient(
      params.credentials.apiToken,
      parsed.linearApiUrl,
    );

    const organization = await this.fetchOrganization(client);
    const teams = await this.fetchAllTeams(client);

    // Order the groups before fetching any roster: the yield cursor is the
    // group id, so emission order must be stable, and resolving each roster
    // only when its turn comes holds one roster in memory rather than every
    // team's at once.
    const groups: Array<{
      groupId: string;
      name: string | null;
      fetchMembers: () => Promise<GroupMemberYield[]>;
    }> = teams.map((team) => ({
      groupId: teamGroupId(team.id),
      name: team.name ?? team.key ?? null,
      fetchMembers: () => this.fetchTeamMembers(client, team.id),
    }));
    groups.push({
      groupId: workspaceMembersGroupId(organization.id),
      name: organization.name
        ? `${organization.name} workspace members`
        : "Workspace members",
      fetchMembers: () => this.fetchWorkspaceMembers(client),
    });
    groups.sort((a, b) => (a.groupId < b.groupId ? -1 : 1));

    for (const group of groups) {
      yield {
        groupId: group.groupId,
        name: group.name,
        members: await group.fetchMembers(),
        cursor: group.groupId,
      };
    }
  }

  /**
   * Issues and cycles are governed by their team's container; project docs
   * by their own project container. Docs whose metadata cannot place them
   * (no teamKey, or a project doc ingested before projectId stamping) wait
   * for the next full pass, which assigns project docs from their sourceId.
   */
  scopeKeyForDocument(metadata: Record<string, unknown>): string | null {
    const kind = metadata.kind;
    if (kind === "project") {
      return typeof metadata.projectId === "string" && metadata.projectId
        ? projectContainerKey(metadata.projectId)
        : null;
    }
    if (kind === "issue" || kind === "cycle") {
      return typeof metadata.teamKey === "string" && metadata.teamKey
        ? teamContainerKey(metadata.teamKey)
        : null;
    }
    return null;
  }

  private async *syncIssuesPhase(params: {
    config: LinearConfig;
    credentials: ConnectorCredentials;
    initialLastSyncedAt: string | undefined;
    getCheckpoint: () => LinearCheckpoint;
    setCheckpoint: (cp: LinearCheckpoint) => void;
  }): AsyncGenerator<ConnectorSyncBatch> {
    const {
      config,
      credentials,
      initialLastSyncedAt,
      getCheckpoint,
      setCheckpoint,
    } = params;

    const client = createLinearClient(
      credentials.apiToken,
      config.linearApiUrl,
    );
    const batchSize = config.batchSize ?? 50;
    const query =
      config.includeComments === false
        ? ISSUES_QUERY_NO_COMMENTS
        : ISSUES_QUERY;

    let prev = getCheckpoint();
    const issueUpdatedAfter = resolveIssueSweepLowerBound(
      prev,
      initialLastSyncedAt,
    );
    let cursor: string | null | undefined = prev.issuePageCursor;
    let hasMoreIssues = true;
    let maxIssueUpdated: string | undefined = prev.lastRawUpdatedAt;

    while (hasMoreIssues) {
      await this.rateLimit();

      const filter = buildIssueFilterForSweep({
        config,
        issueUpdatedAfter,
      });

      const variables: Record<string, unknown> = {
        first: batchSize,
        after: cursor ?? null,
      };
      if (filter) variables.filter = filter;

      const payload = await linearRawRequest<LinearIssuesQueryData>(
        client,
        query,
        variables,
      );

      const conn = payload.issues;
      if (!conn) {
        throw new Error("Linear GraphQL: missing issues connection");
      }

      const issues = conn.nodes ?? [];
      const pageInfo = conn.pageInfo ?? {
        hasNextPage: false,
        endCursor: null,
      };

      const documents: ConnectorDocument[] = [];
      const batchFailures: ConnectorItemFailure[] = [];
      for (const issue of issues) {
        if (issue.comments?.pageInfo?.hasNextPage) {
          this.log.warn(
            { issueId: issue.id },
            "Linear issue has more than 50 comments; truncating.",
          );
        }
        try {
          const doc = issueNodeToDocument(issue, config);
          documents.push(doc);
          maxIssueUpdated = maxIsoString(maxIssueUpdated, issue.updatedAt);
        } catch (error) {
          this.log.warn(
            {
              issueId: issue?.id,
              error: extractErrorMessage(error),
            },
            "Skipping Linear issue after mapping failure",
          );
          batchFailures.push({
            itemId: String(issue?.id ?? "unknown"),
            resource: "linear.issue",
            error: extractErrorMessage(error),
          });
        }
      }

      hasMoreIssues = !!pageInfo.hasNextPage;
      cursor = pageInfo.endCursor ?? null;

      prev = getCheckpoint();
      const nextCheckpoint: LinearCheckpoint = {
        type: "linear",
        // Held until the whole pass ends; see committedLastSyncedAt.
        lastSyncedAt: prev.lastSyncedAt,
        lastRawUpdatedAt: hasMoreIssues
          ? prev.lastRawUpdatedAt
          : maxIsoString(maxIssueUpdated, prev.lastRawUpdatedAt),
        linearSyncPhase: hasMoreIssues
          ? "issues"
          : includeProjectsOrCycles(config),
        issuePageCursor: hasMoreIssues ? (cursor ?? undefined) : undefined,
        issueUpdatedAfter: hasMoreIssues ? issueUpdatedAfter : undefined,
        projectLastRawUpdatedAt: prev.projectLastRawUpdatedAt,
        projectPageCursor: prev.projectPageCursor,
        projectUpdatedAfter: prev.projectUpdatedAfter,
        cycleLastRawUpdatedAt: prev.cycleLastRawUpdatedAt,
        cyclePageCursor: prev.cyclePageCursor,
        cycleUpdatedAfter: prev.cycleUpdatedAfter,
      };

      const moreWorkAfterIssues =
        config.includeProjects === true || config.includeCycles === true;
      const passHasMore = hasMoreIssues || moreWorkAfterIssues;
      const committed = committedLastSyncedAt(nextCheckpoint, passHasMore);
      setCheckpoint(committed);

      yield {
        documents,
        failures: [...batchFailures, ...this.flushFailures()],
        checkpoint: committed,
        hasMore: passHasMore,
      };
    }
  }

  private async *syncProjectsPhase(params: {
    config: LinearConfig;
    credentials: ConnectorCredentials;
    initialLastSyncedAt: string | undefined;
    getCheckpoint: () => LinearCheckpoint;
    setCheckpoint: (cp: LinearCheckpoint) => void;
  }): AsyncGenerator<ConnectorSyncBatch> {
    const {
      config,
      credentials,
      initialLastSyncedAt,
      getCheckpoint,
      setCheckpoint,
    } = params;

    const client = createLinearClient(
      credentials.apiToken,
      config.linearApiUrl,
    );
    const batchSize = config.batchSize ?? 50;

    let prev = getCheckpoint();
    const projectUpdatedAfter = resolveProjectSweepLowerBound(
      prev,
      initialLastSyncedAt,
    );
    let cursor: string | null | undefined = prev.projectPageCursor;
    let hasMore = true;
    let maxProjectUpdated: string | undefined = prev.projectLastRawUpdatedAt;

    while (hasMore) {
      await this.rateLimit();

      const filter = buildProjectFilterForSweep({
        config,
        projectUpdatedAfter,
      });

      const variables: Record<string, unknown> = {
        first: batchSize,
        after: cursor ?? null,
      };
      if (filter) variables.filter = filter;

      const payload = await linearRawRequest<LinearProjectsQueryData>(
        client,
        PROJECTS_QUERY,
        variables,
      );

      const conn = payload.projects;
      if (!conn) {
        throw new Error("Linear GraphQL: missing projects connection");
      }

      const projects = conn.nodes ?? [];
      const pageInfo = conn.pageInfo ?? {
        hasNextPage: false,
        endCursor: null,
      };

      const documents: ConnectorDocument[] = [];
      const batchFailures: ConnectorItemFailure[] = [];
      for (const project of projects) {
        if (project.projectUpdates?.pageInfo?.hasNextPage) {
          this.log.warn(
            { projectId: project.id },
            "Linear project has more than 15 updates; truncating.",
          );
        }
        try {
          documents.push(projectNodeToDocument(project));
          maxProjectUpdated = maxIsoString(
            maxProjectUpdated,
            project.updatedAt,
          );
        } catch (error) {
          this.log.warn(
            {
              projectId: project?.id,
              error: extractErrorMessage(error),
            },
            "Skipping Linear project after mapping failure",
          );
          batchFailures.push({
            itemId: String(project?.id ?? "unknown"),
            resource: "linear.project",
            error: extractErrorMessage(error),
          });
        }
      }

      hasMore = !!pageInfo.hasNextPage;
      cursor = pageInfo.endCursor ?? null;

      prev = getCheckpoint();
      const nextCheckpoint: LinearCheckpoint = {
        type: "linear",
        // Held until the whole pass ends; see committedLastSyncedAt.
        lastSyncedAt: prev.lastSyncedAt,
        lastRawUpdatedAt: prev.lastRawUpdatedAt,
        linearSyncPhase: hasMore
          ? "projects"
          : config.includeCycles === true
            ? "cycles"
            : "issues",
        issuePageCursor: undefined,
        issueUpdatedAfter: undefined,
        projectLastRawUpdatedAt: hasMore
          ? prev.projectLastRawUpdatedAt
          : maxIsoString(maxProjectUpdated, prev.projectLastRawUpdatedAt),
        projectPageCursor: hasMore ? (cursor ?? undefined) : undefined,
        projectUpdatedAfter: hasMore ? projectUpdatedAfter : undefined,
        cycleLastRawUpdatedAt: prev.cycleLastRawUpdatedAt,
        cyclePageCursor: prev.cyclePageCursor,
        cycleUpdatedAfter: prev.cycleUpdatedAfter,
      };

      const passHasMore = hasMore || config.includeCycles === true;
      const committed = committedLastSyncedAt(nextCheckpoint, passHasMore);
      setCheckpoint(committed);

      yield {
        documents,
        failures: [...batchFailures, ...this.flushFailures()],
        checkpoint: committed,
        hasMore: passHasMore,
      };
    }
  }

  private async *syncCyclesPhase(params: {
    config: LinearConfig;
    credentials: ConnectorCredentials;
    initialLastSyncedAt: string | undefined;
    getCheckpoint: () => LinearCheckpoint;
    setCheckpoint: (cp: LinearCheckpoint) => void;
  }): AsyncGenerator<ConnectorSyncBatch> {
    const {
      config,
      credentials,
      initialLastSyncedAt,
      getCheckpoint,
      setCheckpoint,
    } = params;

    const client = createLinearClient(
      credentials.apiToken,
      config.linearApiUrl,
    );
    const batchSize = config.batchSize ?? 50;

    let prev = getCheckpoint();
    const cycleUpdatedAfter = resolveCycleSweepLowerBound(
      prev,
      initialLastSyncedAt,
    );
    let cursor: string | null | undefined = prev.cyclePageCursor;
    let hasMore = true;
    let maxCycleUpdated: string | undefined = prev.cycleLastRawUpdatedAt;

    while (hasMore) {
      await this.rateLimit();

      const filter = buildCycleFilterForSweep({
        config,
        cycleUpdatedAfter,
      });

      const variables: Record<string, unknown> = {
        first: batchSize,
        after: cursor ?? null,
      };
      if (filter) variables.filter = filter;

      const payload = await linearRawRequest<LinearCyclesQueryData>(
        client,
        CYCLES_QUERY,
        variables,
      );

      const conn = payload.cycles;
      if (!conn) {
        throw new Error("Linear GraphQL: missing cycles connection");
      }

      const cycles = conn.nodes ?? [];
      const pageInfo = conn.pageInfo ?? {
        hasNextPage: false,
        endCursor: null,
      };

      const documents: ConnectorDocument[] = [];
      const batchFailures: ConnectorItemFailure[] = [];
      for (const cycle of cycles) {
        try {
          documents.push(cycleNodeToDocument(cycle));
          maxCycleUpdated = maxIsoString(maxCycleUpdated, cycle.updatedAt);
        } catch (error) {
          this.log.warn(
            {
              cycleId: cycle?.id,
              error: extractErrorMessage(error),
            },
            "Skipping Linear cycle after mapping failure",
          );
          batchFailures.push({
            itemId: String(cycle?.id ?? "unknown"),
            resource: "linear.cycle",
            error: extractErrorMessage(error),
          });
        }
      }

      hasMore = !!pageInfo.hasNextPage;
      cursor = pageInfo.endCursor ?? null;

      prev = getCheckpoint();
      const nextCheckpoint: LinearCheckpoint = {
        type: "linear",
        // Held until the whole pass ends; see committedLastSyncedAt.
        lastSyncedAt: prev.lastSyncedAt,
        lastRawUpdatedAt: prev.lastRawUpdatedAt,
        linearSyncPhase: hasMore ? "cycles" : "issues",
        issuePageCursor: undefined,
        issueUpdatedAfter: undefined,
        projectLastRawUpdatedAt: prev.projectLastRawUpdatedAt,
        projectPageCursor: undefined,
        projectUpdatedAfter: undefined,
        cycleLastRawUpdatedAt: hasMore
          ? prev.cycleLastRawUpdatedAt
          : maxIsoString(maxCycleUpdated, prev.cycleLastRawUpdatedAt),
        cyclePageCursor: hasMore ? (cursor ?? undefined) : undefined,
        cycleUpdatedAfter: hasMore ? cycleUpdatedAfter : undefined,
      };

      const committed = committedLastSyncedAt(nextCheckpoint, hasMore);
      setCheckpoint(committed);

      yield {
        documents,
        failures: [...batchFailures, ...this.flushFailures()],
        checkpoint: committed,
        hasMore,
      };
    }
  }

  // ===== Permission-sync helpers =====

  private async *emitTeamContainer(params: {
    containerKey: string;
    team: LinearPermissionTeamNode;
    organizationId: string;
    readIngestedDocuments: ReadIngestedDocuments;
  }): AsyncGenerator<PermissionSnapshotYield> {
    const { containerKey, team, organizationId, readIngestedDocuments } =
      params;

    // A private team is exactly its roster; a public team additionally
    // admits every non-guest workspace member.
    const groups = team.private
      ? [teamGroupId(team.id)]
      : [teamGroupId(team.id), workspaceMembersGroupId(organizationId)];
    yield {
      kind: "container",
      containerKey,
      permissions: { groups },
      cursor: containerKey,
    };

    let afterId: string | null = null;
    for (;;) {
      const { documents, nextAfterId } = await readIngestedDocuments({
        metadataFilter: { teamKey: team.key ?? "" },
        afterId,
        limit: PERMISSION_READBACK_PAGE_SIZE,
      });
      for (const doc of documents) {
        yield {
          kind: "document",
          sourceId: doc.sourceId,
          containerKey,
          cursor: containerKey,
        };
      }
      if (documents.length < PERMISSION_READBACK_PAGE_SIZE) break;
      afterId = nextAfterId;
    }
  }

  private async *emitProjectContainer(params: {
    containerKey: string;
    audience: LinearProjectAudienceNode | undefined;
    docIds: string[];
    teamsById: Map<string, LinearPermissionTeamNode>;
    organizationId: string;
  }): AsyncGenerator<PermissionSnapshotYield> {
    const { containerKey, audience, docIds, teamsById, organizationId } =
      params;

    if (!audience) {
      // The project vanished upstream or the key lost access to it: emit the
      // container with an empty audience so every assigned doc fails closed.
      yield {
        kind: "container",
        containerKey,
        permissions: { users: [], groups: [] },
        audienceResolutionFailed: true,
        cursor: containerKey,
      };
    } else {
      const groups = new Set<string>();
      for (const team of audience.teams?.nodes ?? []) {
        if (!team.id) continue;
        groups.add(teamGroupId(team.id));
        if (teamsById.get(team.id)?.private === false) {
          groups.add(workspaceMembersGroupId(organizationId));
        }
      }
      const users = new Set<string>();
      for (const member of audience.members?.nodes ?? []) {
        if (member.active === false || member.app === true) continue;
        if (member.email) users.add(member.email.toLowerCase());
      }
      if (
        audience.teams?.pageInfo?.hasNextPage ||
        audience.members?.pageInfo?.hasNextPage
      ) {
        // Truncation under-grants (fail-closed direction); flag it loudly.
        this.log.warn(
          { containerKey },
          "Linear project audience truncated beyond the first page of teams/members; unfetched principals will not be granted access.",
        );
      }
      yield {
        kind: "container",
        containerKey,
        permissions: {
          users: [...users].sort(),
          groups: [...groups].sort(),
        },
        cursor: containerKey,
      };
    }

    for (const sourceId of docIds) {
      yield {
        kind: "document",
        sourceId,
        containerKey,
        cursor: containerKey,
      };
    }
  }

  private async fetchOrganization(
    client: LinearClient,
  ): Promise<{ id: string; name?: string }> {
    await this.rateLimit();
    const payload = await linearRawRequest<LinearOrganizationQueryData>(
      client,
      PERMISSION_ORGANIZATION_QUERY,
    );
    const id = payload.organization?.id;
    if (!id) {
      throw new Error(
        "Linear GraphQL: organization id missing; cannot derive collision-safe group ids",
      );
    }
    return { id, name: payload.organization?.name };
  }

  private async fetchAllTeams(
    client: LinearClient,
  ): Promise<LinearPermissionTeamNode[]> {
    const teams: LinearPermissionTeamNode[] = [];
    let after: string | null = null;
    let hasMore = true;
    while (hasMore) {
      await this.rateLimit();
      const payload: LinearTeamsQueryData =
        await linearRawRequest<LinearTeamsQueryData>(
          client,
          PERMISSION_TEAMS_QUERY,
          { first: PERMISSION_TEAMS_PAGE_SIZE, after },
        );
      const conn = payload.teams;
      if (!conn) {
        throw new Error("Linear GraphQL: missing teams connection");
      }
      teams.push(...(conn.nodes ?? []));
      hasMore = !!conn.pageInfo?.hasNextPage;
      after = conn.pageInfo?.endCursor ?? null;
      if (hasMore && !after) break;
    }
    return teams;
  }

  private async fetchTeamMembers(
    client: LinearClient,
    teamId: string,
  ): Promise<GroupMemberYield[]> {
    const members: GroupMemberYield[] = [];
    let after: string | null = null;
    let hasMore = true;
    while (hasMore) {
      await this.rateLimit();
      const payload: LinearTeamMembersQueryData =
        await linearRawRequest<LinearTeamMembersQueryData>(
          client,
          PERMISSION_TEAM_MEMBERS_QUERY,
          { teamId, first: PERMISSION_MEMBERS_PAGE_SIZE, after },
        );
      const conn = payload.team?.members;
      if (!conn) {
        throw new Error(
          `Linear GraphQL: missing members connection for team ${teamId}`,
        );
      }
      members.push(...toGroupMembers(conn.nodes ?? []));
      hasMore = !!conn.pageInfo?.hasNextPage;
      after = conn.pageInfo?.endCursor ?? null;
      if (hasMore && !after) break;
    }
    return members;
  }

  private async fetchWorkspaceMembers(
    client: LinearClient,
  ): Promise<GroupMemberYield[]> {
    const members: GroupMemberYield[] = [];
    let after: string | null = null;
    let hasMore = true;
    while (hasMore) {
      await this.rateLimit();
      const payload: LinearUsersQueryData =
        await linearRawRequest<LinearUsersQueryData>(
          client,
          PERMISSION_WORKSPACE_USERS_QUERY,
          { first: PERMISSION_MEMBERS_PAGE_SIZE, after },
        );
      const conn = payload.users;
      if (!conn) {
        throw new Error("Linear GraphQL: missing users connection");
      }
      // Guests are excluded here by design: the workspace group is the
      // audience of PUBLIC teams, which guests cannot browse. Guests gain
      // access only through the rosters of teams they were invited to.
      members.push(
        ...toGroupMembers(
          (conn.nodes ?? []).filter((user) => user.guest !== true),
        ),
      );
      hasMore = !!conn.pageInfo?.hasNextPage;
      after = conn.pageInfo?.endCursor ?? null;
      if (hasMore && !after) break;
    }
    return members;
  }

  private async fetchProjectAudiences(
    client: LinearClient,
    projectIds: string[],
  ): Promise<Map<string, LinearProjectAudienceNode>> {
    const audiences = new Map<string, LinearProjectAudienceNode>();
    for (
      let start = 0;
      start < projectIds.length;
      start += PERMISSION_PROJECTS_CHUNK_SIZE
    ) {
      const chunk = projectIds.slice(
        start,
        start + PERMISSION_PROJECTS_CHUNK_SIZE,
      );
      await this.rateLimit();
      const payload = await linearRawRequest<LinearProjectAudiencesQueryData>(
        client,
        PERMISSION_PROJECT_AUDIENCES_QUERY,
        {
          first: PERMISSION_PROJECTS_CHUNK_SIZE,
          filter: { id: { in: chunk } },
        },
      );
      for (const node of payload.projects?.nodes ?? []) {
        audiences.set(node.id, node);
      }
    }
    return audiences;
  }
}

// ===== SDK helpers =====

const RAW_REQUEST_MAX_RETRIES = 3;
const RAW_REQUEST_BASE_DELAY_MS = 1_000;
const RAW_REQUEST_MAX_DELAY_MS = 10_000;

/**
 * Create a LinearClient instance from credentials.
 * Uses the official @linear/sdk for auth, client management, and error handling.
 *
 * The SDK expects the full GraphQL endpoint URL (e.g. https://api.linear.app/graphql),
 * but our config stores the base URL. For custom URLs we append `/graphql`.
 */
function createLinearClient(apiToken: string, apiUrl?: string): LinearClient {
  const opts: { apiKey: string; apiUrl?: string } = { apiKey: apiToken };
  if (apiUrl && apiUrl !== DEFAULT_LINEAR_API_URL) {
    // SDK expects the full GraphQL endpoint, config stores the base URL
    const normalized = apiUrl.replace(/\/+$/, "");
    opts.apiUrl = `${normalized}/graphql`;
  }
  return new LinearClient(opts);
}

/**
 * Execute a raw GraphQL query through the LinearClient's internal GraphQL client.
 * This avoids N+1 lazy-loading issues while still leveraging the SDK for auth.
 *
 * Includes retry logic with exponential backoff for transient errors and rate
 * limits, since the SDK does not provide built-in retry.
 */
async function linearRawRequest<T>(
  client: LinearClient,
  query: string,
  variables?: Record<string, unknown>,
): Promise<T> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= RAW_REQUEST_MAX_RETRIES; attempt++) {
    try {
      const response = await client.client.rawRequest<
        T,
        Record<string, unknown>
      >(query, variables ?? {});

      if (!response.data) {
        throw new Error("Linear GraphQL: empty data");
      }

      return response.data;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));

      if (attempt < RAW_REQUEST_MAX_RETRIES && isRetryableGqlError(error)) {
        const delay = Math.min(
          RAW_REQUEST_BASE_DELAY_MS * 2 ** attempt +
            Math.random() * 0.25 * RAW_REQUEST_BASE_DELAY_MS * 2 ** attempt,
          RAW_REQUEST_MAX_DELAY_MS,
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }

      throw lastError;
    }
  }

  throw lastError || new Error("Unknown error during Linear GraphQL request");
}

/** Determine whether a rawRequest error is worth retrying. */
function isRetryableGqlError(error: unknown): boolean {
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    return (
      msg.includes("rate") ||
      msg.includes("429") ||
      msg.includes("ratelimit") ||
      msg.includes("timeout") ||
      msg.includes("econnreset") ||
      msg.includes("econnrefused") ||
      msg.includes("etimedout") ||
      msg.includes("socket") ||
      msg.includes("network") ||
      msg.includes("fetch") ||
      msg.includes("500") ||
      msg.includes("502") ||
      msg.includes("503") ||
      msg.includes("504")
    );
  }
  return false;
}

// ===== Config parsing =====

function parseLinearConfig(
  config: Record<string, unknown>,
): LinearConfig | null {
  const result = LinearConfigSchema.safeParse({
    type: "linear",
    linearApiUrl: DEFAULT_LINEAR_API_URL,
    ...config,
  });
  return result.success ? result.data : null;
}

function includeProjectsOrCycles(config: LinearConfig): LinearSyncPhase {
  if (config.includeProjects === true) return "projects";
  if (config.includeCycles === true) return "cycles";
  return "issues";
}

/**
 * Re-map a checkpoint phase to account for feature flags that may have been
 * toggled since the checkpoint was written. Prevents a stale "projects" phase
 * from blocking cycles when includeProjects has since been disabled.
 */
function applyFeatureFlags(
  phase: LinearSyncPhase,
  includeProjects: boolean,
  includeCycles: boolean,
): LinearSyncPhase {
  if (phase === "projects" && !includeProjects) {
    return includeCycles ? "cycles" : "issues";
  }
  if (phase === "cycles" && !includeCycles) {
    return "issues";
  }
  return phase;
}

/**
 * Resolve the lower-bound timestamp for the issues sweep.
 *
 * Priority:
 *  1. Cursor + stored lower-bound from a mid-page resume.
 *  2. The issues-specific raw watermark from the previous completed run.
 *  3. The lastSyncedAt captured at the start of the current run (before any
 *     phase updates it), minus the safety buffer.
 */
function resolveIssueSweepLowerBound(
  cp: LinearCheckpoint,
  initialLastSyncedAt: string | undefined,
): string | undefined {
  if (cp.issuePageCursor && cp.issueUpdatedAfter) {
    return cp.issueUpdatedAfter;
  }
  if (cp.lastRawUpdatedAt) {
    return cp.lastRawUpdatedAt;
  }
  if (!initialLastSyncedAt) return undefined;
  const d = new Date(initialLastSyncedAt);
  d.setTime(d.getTime() - INCREMENTAL_SAFETY_BUFFER_MS);
  return d.toISOString();
}

/**
 * Resolve the lower-bound timestamp for the projects sweep.
 *
 * Priority:
 *  1. Cursor + stored lower-bound from a mid-page resume.
 *  2. The projects-specific raw watermark from the previous completed run.
 *  3. The lastSyncedAt captured at the start of the current run (before any
 *     phase updates it), minus the safety buffer.
 *
 * Using initialLastSyncedAt rather than the live cp.lastSyncedAt is critical:
 * by the time this function is called, the issues phase has already advanced
 * cp.lastSyncedAt to the newest issue seen. Falling back to that value would
 * cause projects updated between the old watermark and the newest issue to be
 * silently skipped.
 */
function resolveProjectSweepLowerBound(
  cp: LinearCheckpoint,
  initialLastSyncedAt: string | undefined,
): string | undefined {
  if (cp.projectPageCursor && cp.projectUpdatedAfter) {
    return cp.projectUpdatedAfter;
  }
  if (cp.projectLastRawUpdatedAt) {
    return cp.projectLastRawUpdatedAt;
  }
  if (!initialLastSyncedAt) return undefined;
  const d = new Date(initialLastSyncedAt);
  d.setTime(d.getTime() - INCREMENTAL_SAFETY_BUFFER_MS);
  return d.toISOString();
}

/**
 * Resolve the lower-bound timestamp for the cycles sweep.
 *
 * Same rationale as resolveProjectSweepLowerBound: uses initialLastSyncedAt
 * rather than the live cp.lastSyncedAt to avoid skipping cycles that updated
 * during the window covered by the issues phase.
 */
function resolveCycleSweepLowerBound(
  cp: LinearCheckpoint,
  initialLastSyncedAt: string | undefined,
): string | undefined {
  if (cp.cyclePageCursor && cp.cycleUpdatedAfter) {
    return cp.cycleUpdatedAfter;
  }
  if (cp.cycleLastRawUpdatedAt) {
    return cp.cycleLastRawUpdatedAt;
  }
  if (!initialLastSyncedAt) return undefined;
  const d = new Date(initialLastSyncedAt);
  d.setTime(d.getTime() - INCREMENTAL_SAFETY_BUFFER_MS);
  return d.toISOString();
}

function buildIssueFilterForSweep(params: {
  config: LinearConfig;
  issueUpdatedAfter?: string;
}): Record<string, unknown> | undefined {
  const { config, issueUpdatedAfter } = params;
  const filter: Record<string, unknown> = {};

  if (config.teamIds?.length) {
    filter.team = { id: { in: config.teamIds } };
  }
  if (config.projectIds?.length) {
    filter.project = { id: { in: config.projectIds } };
  }
  if (config.states?.length) {
    const stateIds = config.states.filter(isLikelyLinearId);
    const stateNames = config.states.filter((s) => !isLikelyLinearId(s));
    if (stateIds.length > 0 && stateNames.length > 0) {
      filter.or = [
        { state: { id: { in: stateIds } } },
        { state: { name: { in: stateNames } } },
      ];
    } else if (stateIds.length > 0) {
      filter.state = { id: { in: stateIds } };
    } else {
      filter.state = { name: { in: stateNames } };
    }
  }

  if (issueUpdatedAfter) {
    filter.updatedAt = { gt: issueUpdatedAfter };
  }

  return Object.keys(filter).length ? filter : undefined;
}

function buildProjectFilterForSweep(params: {
  config: LinearConfig;
  projectUpdatedAfter?: string;
}): Record<string, unknown> | undefined {
  const { config, projectUpdatedAfter } = params;
  const filter: Record<string, unknown> = {};

  if (config.projectIds?.length) {
    filter.id = { in: config.projectIds };
  }
  if (config.teamIds?.length) {
    filter.accessibleTeams = { id: { in: config.teamIds } };
  }

  if (projectUpdatedAfter) {
    filter.updatedAt = { gt: projectUpdatedAfter };
  }

  return Object.keys(filter).length ? filter : undefined;
}

function buildCycleFilterForSweep(params: {
  config: LinearConfig;
  cycleUpdatedAfter?: string;
}): Record<string, unknown> | undefined {
  const { config, cycleUpdatedAfter } = params;
  const filter: Record<string, unknown> = {};

  if (config.teamIds?.length) {
    filter.team = { id: { in: config.teamIds } };
  }

  if (cycleUpdatedAfter) {
    filter.updatedAt = { gt: cycleUpdatedAfter };
  }

  return Object.keys(filter).length ? filter : undefined;
}

/**
 * `lastSyncedAt` is only the fallback lower bound for a phase with no
 * watermark of its own, so it may move only once every phase of the pass has
 * finished. Advancing it mid-pass (as each batch used to) let a continuation
 * run, which reads it back as its starting value, skip projects and cycles
 * updated before the newest issue of the interrupted run.
 */
function committedLastSyncedAt(
  checkpoint: LinearCheckpoint,
  passHasMore: boolean,
): LinearCheckpoint {
  if (passHasMore) return checkpoint;
  return {
    ...checkpoint,
    lastSyncedAt: [
      checkpoint.lastRawUpdatedAt,
      checkpoint.projectLastRawUpdatedAt,
      checkpoint.cycleLastRawUpdatedAt,
    ].reduce<string | undefined>(
      (latest, watermark) => maxIsoString(latest, watermark),
      checkpoint.lastSyncedAt,
    ),
  };
}

function maxIsoString(
  a?: string | null,
  b?: string | null,
): string | undefined {
  if (!a) return b ?? undefined;
  if (!b) return a;
  return new Date(a) > new Date(b) ? a : b;
}

function isLikelyLinearId(value: string): boolean {
  // Linear IDs are UUID-like; names like "In Progress" should route to name filter.
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}

function issueNodeToDocument(
  issue: LinearIssueNode,
  config: LinearConfig,
): ConnectorDocument {
  const labels =
    issue.labels?.nodes
      ?.map((l: { name?: string }) => l.name)
      .filter(Boolean) ?? [];

  const metadata: Record<string, unknown> = {
    kind: "issue",
    identifier: issue.identifier,
    state: issue.state?.name,
    teamKey: issue.team?.key,
    team: issue.team?.name,
    projectId: issue.project?.id,
    project: issue.project?.name,
    labels,
  };

  const title =
    issue.identifier && issue.title
      ? `${issue.identifier}: ${issue.title}`
      : (issue.title ?? issue.identifier ?? issue.id);

  const contentParts = [
    `# ${title}`,
    "",
    `State: ${issue.state?.name ?? ""}`,
    `Team: ${issue.team?.name ?? issue.team?.key ?? ""}`,
    `Project: ${issue.project?.name ?? ""}`,
    labels.length > 0 ? `Labels: ${labels.join(", ")}` : "Labels:",
    "",
    issue.description ?? "",
  ];

  if (config.includeComments !== false && issue.comments?.nodes?.length) {
    contentParts.push("", "## Comments", "");
    for (const comment of issue.comments.nodes) {
      const author = comment.user?.name ?? "Unknown";
      const date = comment.createdAt
        ? new Date(comment.createdAt).toISOString().slice(0, 10)
        : "";
      const body = comment.body ?? "";
      if (body.trim()) {
        contentParts.push(`**${author}** (${date}): ${body}`);
      }
    }
  }

  return {
    id: issue.id,
    title,
    content: contentParts.join("\n"),
    sourceUrl: issue.url,
    metadata,
    updatedAt: issue.updatedAt ? new Date(issue.updatedAt) : undefined,
  };
}

function projectNodeToDocument(project: LinearProjectNode): ConnectorDocument {
  const updates = project.projectUpdates?.nodes ?? [];
  const contentParts = [
    `# ${project.name}`,
    "",
    project.description ?? "",
    "",
    project.content ?? "",
  ];

  if (updates.length > 0) {
    contentParts.push("", "## Project updates", "");
    for (const u of updates) {
      const author = u.user?.name ?? "Unknown";
      const date = u.createdAt
        ? new Date(u.createdAt).toISOString().slice(0, 10)
        : "";
      const body = u.body ?? "";
      if (body.trim()) {
        contentParts.push(`**${author}** (${date}): ${body}`);
      }
    }
  }

  return {
    id: projectSourceId(project.id),
    title: project.name ?? project.id,
    content: contentParts.join("\n"),
    sourceUrl: project.url,
    metadata: {
      kind: "project",
      state: project.state,
      projectId: project.id,
    },
    // Permission-sync bookkeeping only (scopeKeyForDocument): must not
    // re-chunk the corpus that predates the stamp.
    operationalMetadataKeys: ["projectId"],
    updatedAt: project.updatedAt ? new Date(project.updatedAt) : undefined,
  };
}

// ===== Permission-sync mapping =====

function teamContainerKey(teamKey: string): string {
  return `team:${teamKey}`;
}

function projectContainerKey(projectId: string): string {
  return `project:${projectId}`;
}

/**
 * Group ids embed Linear's globally-unique UUIDs (team id / organization id)
 * so the `group:linear_<id>` ACL tokens of two Linear connectors can never
 * collide, even across separate Linear workspaces.
 */
function teamGroupId(teamId: string): string {
  return `team-${teamId}`;
}

function workspaceMembersGroupId(organizationId: string): string {
  return `workspace-members-${organizationId}`;
}

function toGroupMembers(nodes: LinearPermissionUserNode[]): GroupMemberYield[] {
  const members: GroupMemberYield[] = [];
  for (const user of nodes) {
    // Suspended users cannot sign in to Linear; they belong in no audience.
    if (user.active === false) continue;
    members.push({
      accountId: user.id,
      displayName: user.name ?? null,
      email: user.email ? user.email.toLowerCase() : null,
      accountType:
        user.app === true ? "app" : user.guest === true ? "guest" : "member",
    });
  }
  return members;
}

/**
 * Ingested project docs grouped by project id, discovered from read-back.
 * The id comes from the stamped `projectId` metadata when present, else from
 * the `linear-project-<id>` sourceId (docs ingested before the stamp).
 * Unparseable docs stay unassigned and fail closed via the pass's sweep.
 */
async function collectProjectDocs(
  readIngestedDocuments: ReadIngestedDocuments,
): Promise<Map<string, string[]>> {
  const byProject = new Map<string, string[]>();
  let afterId: string | null = null;
  for (;;) {
    const { documents, nextAfterId } = await readIngestedDocuments({
      metadataFilter: { kind: "project" },
      afterId,
      limit: PERMISSION_READBACK_PAGE_SIZE,
    });
    for (const doc of documents) {
      const stamped = doc.metadata?.projectId;
      const projectId =
        typeof stamped === "string" && stamped
          ? stamped
          : sourceIdToProjectId(doc.sourceId);
      if (!projectId) continue;
      const docIds = byProject.get(projectId);
      if (docIds) docIds.push(doc.sourceId);
      else byProject.set(projectId, [doc.sourceId]);
    }
    if (documents.length < PERMISSION_READBACK_PAGE_SIZE) break;
    afterId = nextAfterId;
  }
  for (const docIds of byProject.values()) docIds.sort();
  return byProject;
}

function sourceIdToProjectId(sourceId: string): string | null {
  const prefix = "linear-project-";
  return sourceId.startsWith(prefix) ? sourceId.slice(prefix.length) : null;
}

function cycleNodeToDocument(cycle: LinearCycleNode): ConnectorDocument {
  const lines = [
    `# Cycle ${cycle.number ?? ""}: ${cycle.name ?? cycle.id}`,
    "",
    cycle.description ?? "",
    "",
    `Team: ${cycle.team?.name ?? cycle.team?.key ?? ""}`,
    `Starts: ${cycle.startsAt ?? ""}`,
    `Ends: ${cycle.endsAt ?? ""}`,
    `Completed: ${cycle.completedAt ?? ""}`,
    `Active: ${cycle.isActive ?? ""}`,
  ];

  return {
    id: cycleSourceId(cycle.id),
    title: cycle.name ?? `Cycle ${cycle.number ?? cycle.id}`,
    content: lines.join("\n"),
    metadata: {
      kind: "cycle",
      number: cycle.number,
      teamKey: cycle.team?.key,
      team: cycle.team?.name,
    },
    updatedAt: cycle.updatedAt ? new Date(cycle.updatedAt) : undefined,
  };
}
