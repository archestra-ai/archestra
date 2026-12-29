import {
  ADMIN_ROLE_NAME,
  PERMISSION_SYNC_FOLLOW_DOCUMENTS_SCHEDULE,
} from "@archestra/shared";
import { sql } from "drizzle-orm";
import config from "@/config";
import db from "@/database";
import { enterpriseTier } from "@/enterprise-tier";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { knowledgeSourceAccessControlService } from "@/knowledge-base";
import {
  buildContainerToken,
  buildGroupToken,
} from "@/knowledge-base/acl-tokens";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import {
  AgentConnectorAssignmentModel,
  AgentKnowledgeBaseModel,
  AgentModel,
  ConnectorRunModel,
  GithubAppConfigModel,
  KbChunkModel,
  KbContainerAclModel,
  KbDocumentModel,
  KbExternalGroupModel,
  KbExternalUserGroupModel,
  KnowledgeBaseConnectorModel,
  KnowledgeBaseModel,
  OrganizationModel,
  TaskModel,
} from "@/models";
import AuditLogModel from "@/models/audit-log";
import MemberModel from "@/models/member";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import { secretManager } from "@/secrets-manager";
import {
  accessGrants,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "@/test";
import type { ConnectorConfig, User } from "@/types";
import { drainBackgroundWork } from "@/utils/background-work";

describe("knowledge base routes", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    // Grants reach members only. Tests that need another role set it below.
    await makeMember(user.id, organizationId, { role: ADMIN_ROLE_NAME });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (request as typeof request & { user: unknown }).user = user;
      (
        request as typeof request & {
          organizationId: string;
        }
      ).organizationId = organizationId;
    });

    registerAuditLogHook(app);

    const { default: knowledgeBaseRoutes } = await import("./knowledge-base");
    await app.register(knowledgeBaseRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  test("GitHub path configuration survives create, edit and reload without changing legacy defaults", async () => {
    const githubConfig = {
      type: "github",
      githubUrl: "https://api.github.com",
      owner: "example-org",
      repos: ["repo-a", "example-org/repo-b"],
      includeRepositoryFiles: true,
      includePaths: ["legacy"],
      repositoryOverrides: [
        {
          repository: "example-org/repo-a",
          includePaths: ["docs"],
          excludePaths: ["docs/internal"],
        },
        {
          repository: "example-org/repo-b",
          includePaths: [],
          excludePaths: ["drafts"],
        },
      ],
    };
    const created = await app.inject({
      method: "POST",
      url: "/api/connectors",
      payload: {
        name: "Repository path fixture",
        connectorType: "github",
        config: githubConfig,
        credentials: { apiToken: "local-fixture-token" },
        enabled: false,
      },
    });
    expect(created.statusCode, created.body).toBe(200);
    const id = created.json().id;
    const read = await app.inject({
      method: "GET",
      url: `/api/connectors/${id}`,
    });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json().config).toMatchObject(githubConfig);
    const edited = {
      ...githubConfig,
      repositoryOverrides: [
        {
          repository: "example-org/repo-a",
          includePaths: ["handbook"],
          excludePaths: [],
        },
        githubConfig.repositoryOverrides[1],
      ],
    };
    const updated = await app.inject({
      method: "PUT",
      url: `/api/connectors/${id}`,
      payload: { config: edited },
    });
    expect(updated.statusCode, updated.body).toBe(200);
    const reloaded = await app.inject({
      method: "GET",
      url: `/api/connectors/${id}`,
    });
    expect(reloaded.statusCode, reloaded.body).toBe(200);
    expect(reloaded.json().config).toMatchObject(edited);
    expect(JSON.stringify(reloaded.json())).not.toContain(
      "local-fixture-token",
    );
    await drainBackgroundWork();
    const { data } = await AuditLogModel.findPaginated({
      organizationId,
      resourceType: "connector",
      limit: 20,
      offset: 0,
    });
    const audit = data.find(
      (entry) => entry.resourceId === id && entry.httpMethod === "PUT",
    );
    expect(audit?.action).toBe("connector.updated");
    expect(audit?.outcome).toBe("success");
    expect(audit?.before?.githubRepositorySettings).toMatchObject({
      defaults: { includePaths: ["legacy"] },
      repositories: githubConfig.repositoryOverrides,
    });
    expect(audit?.after?.githubRepositorySettings).toMatchObject({
      defaults: { includePaths: ["legacy"] },
      repositories: edited.repositoryOverrides,
    });
    expect(JSON.stringify(audit)).not.toContain("local-fixture-token");
  });

  test("GitHub file filters reject unsupported patterns on create and update without altering stored config", async () => {
    const config = {
      type: "github",
      githubUrl: "https://api.github.com",
      owner: "example-org",
      fileTypes: ["*.md", "Dockerfile"],
    };
    const invalid = await app.inject({
      method: "POST",
      url: "/api/connectors",
      payload: {
        name: "Invalid filter",
        connectorType: "github",
        config: { ...config, fileTypes: ["docs/*.md"] },
        credentials: { apiToken: "fixture" },
        enabled: false,
      },
    });
    expect(invalid.statusCode, invalid.body).toBe(400);
    expect(invalid.body).toContain("Paths and glob patterns are not supported");
    const created = await app.inject({
      method: "POST",
      url: "/api/connectors",
      payload: {
        name: "Valid filters",
        connectorType: "github",
        config,
        credentials: { apiToken: "fixture" },
        enabled: false,
      },
    });
    expect(created.statusCode, created.body).toBe(200);
    const id = created.json().id;
    const updated = await app.inject({
      method: "PUT",
      url: `/api/connectors/${id}`,
      payload: {
        config: {
          ...config,
          repositoryOverrides: [
            { repository: "example-org/docs", fileTypes: ["Dockerfile*"] },
          ],
        },
      },
    });
    expect(updated.statusCode, updated.body).toBe(400);
    const read = await app.inject({
      method: "GET",
      url: `/api/connectors/${id}`,
    });
    expect(read.json().config).toMatchObject(config);
    expect(read.json().config.repositoryOverrides).toBeUndefined();
  });

  test("single-resource responses expose persisted labels and label drift", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/knowledge-bases",
      payload: {
        name: "Label drift fixture",
        labels: [{ key: "stage", value: "initial" }],
      },
    });
    expect(created.statusCode, created.body).toBe(200);
    const id = created.json().id;
    expect(created.json().labels).toEqual([
      expect.objectContaining({ key: "stage", value: "initial" }),
    ]);
    const read = await app.inject({
      method: "GET",
      url: `/api/knowledge-bases/${id}`,
    });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json().labels).toEqual(created.json().labels);
    const updated = await app.inject({
      method: "PUT",
      url: `/api/knowledge-bases/${id}`,
      payload: { labels: [{ key: "stage", value: "changed" }] },
    });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json().labels).toEqual([
      expect.objectContaining({ key: "stage", value: "changed" }),
    ]);
    const preserved = await app.inject({
      method: "PUT",
      url: `/api/knowledge-bases/${id}`,
      payload: { description: "Unrelated update" },
    });
    expect(preserved.json().labels).toEqual(updated.json().labels);
    const cleared = await app.inject({
      method: "PUT",
      url: `/api/knowledge-bases/${id}`,
      payload: { labels: [] },
    });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json().labels).toEqual([]);
    const refreshed = await app.inject({
      method: "GET",
      url: `/api/knowledge-bases/${id}`,
    });
    expect(refreshed.json().labels).toEqual([]);
  });

  // Like the author of every other resource, the creator of a knowledge base
  // or connector gets full access with no `initialGrants`. A non-admin who
  // made one could not reach it before.
  describe("creator access", () => {
    test("a non-admin creator reaches the knowledge base and connector they create, and others do not", async ({
      makeUser,
    }) => {
      await MemberModel.updateRole(user.id, organizationId, "editor");
      const creator = user;
      const knowledgeBase = await app.inject({
        method: "POST",
        url: "/api/knowledge-bases",
        payload: { name: "Creator notes" },
      });
      expect(knowledgeBase.statusCode, knowledgeBase.body).toBe(200);
      const connector = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "Creator Jira",
          connectorType: "jira",
          config: {
            type: "jira",
            jiraBaseUrl: "https://test.atlassian.net",
            isCloud: true,
            projectKey: "TEST",
          },
          credentials: { email: "user@example.com", apiToken: "token" },
        },
      });
      expect(connector.statusCode, connector.body).toBe(200);
      const urls = [
        `/api/knowledge-bases/${knowledgeBase.json().id}`,
        `/api/connectors/${connector.json().id}`,
      ];

      for (const url of urls) {
        expect((await app.inject({ method: "GET", url })).statusCode).toBe(200);
      }
      for (const [resource, scope] of [
        ["knowledgeBase", knowledgeBase.json().id],
        ["knowledgeConnector", connector.json().id],
      ] as const) {
        const policy = await ResourcePermissionPolicyModel.find({
          organizationId,
          resource,
          scope,
        });
        expect(policy?.grants).toEqual([
          expect.objectContaining({
            subject: { type: "user", id: creator.id },
            actions: expect.arrayContaining(["manage-permissions", "delete"]),
          }),
        ]);
      }

      user = await makeUser();
      await MemberModel.updateRole(user.id, organizationId, "editor");
      for (const url of urls) {
        expect((await app.inject({ method: "GET", url })).statusCode).toBe(404);
      }
    });
  });

  describe("knowledge base team access", () => {
    test("personal knowledge bases belong to their creator and stay hidden from other members", async ({
      makeMember,
      makeUser,
      makeKnowledgeBase,
    }) => {
      await MemberModel.updateRole(user.id, organizationId, "member");
      const owner = user;
      const created = await app.inject({
        method: "POST",
        url: "/api/knowledge-bases",
        payload: { name: "Research notes" },
      });
      expect(created.statusCode).toBe(200);
      const id = created.json().id;
      expect(await KnowledgeBaseModel.findById(id)).toMatchObject({
        createdBy: owner.id,
        teamIds: [],
      });
      const hiddenOwner = await makeUser();
      const hidden = await makeKnowledgeBase(organizationId, {
        createdBy: hiddenOwner.id,
      });
      const list = await app.inject({
        method: "GET",
        url: "/api/knowledge-bases?scope=personal&limit=1",
      });
      expect(list.statusCode).toBe(200);
      expect(list.json().pagination.total).toBe(1);
      expect(list.json().data[0].id).toBe(id);
      for (const method of ["GET", "PUT", "DELETE"] as const) {
        const response = await app.inject({
          method,
          url: `/api/knowledge-bases/${hidden.id}`,
          ...(method === "PUT" ? { payload: { name: "Taken" } } : {}),
        });
        expect(response.statusCode).toBe(404);
      }
      user = hiddenOwner;
      await makeMember(user.id, organizationId, { role: "member" });
      expect(
        (await app.inject({ method: "GET", url: `/api/knowledge-bases/${id}` }))
          .statusCode,
      ).toBe(404);
      // Sharing is a grant now; the owner shares through the permissions API.
      await ResourcePermissionPolicyModel.replace({
        organizationId,
        resource: "knowledgeBase",
        scope: id,
        revision:
          (
            await ResourcePermissionPolicyModel.find({
              organizationId,
              resource: "knowledgeBase",
              scope: id,
            })
          )?.revision ?? 0,
        grants: [
          {
            subject: { type: "user", id: owner.id },
            actions: ["read", "use", "update", "delete", "manage-permissions"],
          },
          {
            subject: { type: "organization", id: "*" },
            actions: ["read", "use"],
          },
        ],
      });
      user = hiddenOwner;
      expect(
        (await app.inject({ method: "GET", url: `/api/knowledge-bases/${id}` }))
          .statusCode,
      ).toBe(200);
    });

    test("scope and owner filters agree with pagination and keep other personal bases out of the default admin view", async ({
      makeUser,
      makeKnowledgeBase,
      makeTeam,
    }) => {
      await MemberModel.updateRole(user.id, organizationId, "admin");
      const other = await makeUser();
      const team = await makeTeam(organizationId, user.id);
      const own = await makeKnowledgeBase(organizationId, {
        createdBy: user.id,
      });
      const theirs = await makeKnowledgeBase(organizationId, {
        createdBy: other.id,
      });
      const shared = await makeKnowledgeBase(organizationId, {
        access: { teams: [team.id] },
      });
      const org = await makeKnowledgeBase(organizationId);
      // The personal / team / org label comes from each base's own grants.
      for (const [kb, subject] of [
        [own, { type: "user", id: user.id }],
        [theirs, { type: "user", id: other.id }],
        [shared, { type: "team", id: team.id }],
        [org, { type: "role", id: "member" }],
      ] as const) {
        await ResourcePermissionPolicyModel.replace({
          organizationId,
          resource: "knowledgeBase",
          scope: kb.id,
          revision: 0,
          grants: [{ subject, actions: ["read", "use"] }],
        });
      }
      for (const [query, ids] of [
        ["excludeOtherPersonal=true", [own.id, shared.id, org.id]],
        ["excludeOtherPersonal=false", [own.id, theirs.id, shared.id, org.id]],
        [`scope=personal&authorIds=${user.id}`, [own.id]],
        [`scope=personal&excludeAuthorIds=${user.id}`, [theirs.id]],
        [`scope=team&teamIds=${team.id}`, [shared.id]],
        ["scope=org", [org.id]],
      ] as const) {
        const response = await app.inject({
          method: "GET",
          url: `/api/knowledge-bases?${query}`,
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().pagination.total).toBe(ids.length);
        expect(
          response
            .json()
            .data.map((kb: { id: string }) => kb.id)
            .sort(),
        ).toEqual([...ids].sort());
      }
    });

    test("refuses the retired sharing fields on an update and changes nothing", async ({
      makeTeam,
      makeKnowledgeBase,
    }) => {
      await MemberModel.updateRole(user.id, organizationId, "admin");
      const engineering = await makeTeam(organizationId, user.id);
      const kb = await makeKnowledgeBase(organizationId);
      for (const payload of [
        { visibility: "team-scoped", teamIds: [engineering.id] },
        { name: "Renamed", teamIds: [engineering.id] },
      ]) {
        const response = await app.inject({
          method: "PUT",
          url: `/api/knowledge-bases/${kb.id}`,
          payload,
        });
        expect(response.statusCode, response.body).toBe(400);
        expect(response.body).toContain("This field is retired");
      }
      expect(await KnowledgeBaseModel.findById(kb.id)).toMatchObject({
        name: kb.name,
        visibility: kb.visibility,
        teamIds: kb.teamIds,
      });
    });

    test("filters before pagination, hides direct reads and mutations, and inherits parent-team access", async ({
      makeTeam,
      makeTeamMember,
      makeKnowledgeBase,
      makeUser,
    }) => {
      await MemberModel.updateRole(user.id, organizationId, "member");
      const owner = await makeUser();
      const parent = await makeTeam(organizationId, owner.id);
      const child = await makeTeam(organizationId, owner.id, {
        parentId: parent.id,
      });
      await makeTeamMember(child.id, user.id);
      const sibling = await makeTeam(organizationId, owner.id);
      const visible = await makeKnowledgeBase(organizationId, {
        access: { teams: [parent.id, sibling.id] },
      });
      const hidden = await makeKnowledgeBase(organizationId, {
        access: { teams: [sibling.id] },
      });
      const response = await app.inject({
        method: "GET",
        url: "/api/knowledge-bases?limit=1&offset=0",
      });
      expect(response.json().pagination.total).toBe(1);
      expect(response.json().data.map((kb: { id: string }) => kb.id)).toEqual([
        visible.id,
      ]);
      for (const method of ["GET", "PUT", "DELETE"] as const) {
        const denied = await app.inject({
          method,
          url: `/api/knowledge-bases/${hidden.id}`,
          ...(method === "PUT" ? { payload: { name: "Changed" } } : {}),
        });
        expect(denied.statusCode).toBe(404);
      }
      expect(await KnowledgeBaseModel.findById(hidden.id)).not.toBeNull();
    });

    test("refuses the retired visibility and teamIds fields on create", async ({
      makeTeam,
    }) => {
      // Who can reach a new base is its initial grants alone; the old sharing
      // fields are refused rather than silently dropped.
      const team = await makeTeam(organizationId, user.id);
      const response = await app.inject({
        method: "POST",
        url: "/api/knowledge-bases",
        payload: {
          name: "Restricted",
          visibility: "team-scoped",
          teamIds: [team.id],
        },
      });
      expect(response.statusCode).toBe(400);
      expect(
        await KnowledgeBaseModel.countByOrganization({ organizationId }),
      ).toBe(0);
    });

    test("creates a KB shared with multiple teams", async ({ makeTeam }) => {
      await MemberModel.updateRole(user.id, organizationId, "admin");
      const first = await makeTeam(organizationId, user.id);
      const second = await makeTeam(organizationId, user.id);
      const response = await app.inject({
        method: "POST",
        url: "/api/knowledge-bases",
        payload: {
          name: "Shared",
          initialGrants: [first.id, second.id].map((id) => ({
            subject: { type: "team" as const, id },
            actions: ["read" as const, "use" as const],
          })),
        },
      });
      expect(response.statusCode).toBe(200);
      const policy = await ResourcePermissionPolicyModel.find({
        organizationId,
        resource: "knowledgeBase",
        scope: response.json().id,
      });
      expect(
        policy?.grants
          .filter((grant) => grant.subject.type === "team")
          .map((grant) => grant.subject.id)
          .sort(),
      ).toEqual([first.id, second.id].sort());
    });
  });

  // ===== Knowledge Base CRUD =====

  describe("POST /api/knowledge-bases", () => {
    test("creates a knowledge base", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/knowledge-bases",
        payload: { name: "Test KB" },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toHaveProperty("id");
      expect(body.name).toBe("Test KB");
      expect(body.organizationId).toBe(organizationId);
      expect(body).toHaveProperty("createdAt");
      expect(body).toHaveProperty("updatedAt");
    });

    test("creates a knowledge base with description", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/knowledge-bases",
        payload: { name: "KB With Desc", description: "A useful description" },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.name).toBe("KB With Desc");
      expect(body.description).toBe("A useful description");
    });

    test("returns 400 when name is missing", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/knowledge-bases",
        payload: {},
      });

      expect(response.statusCode).toBe(400);
    });

    test("returns 400 when name is empty string", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/knowledge-bases",
        payload: { name: "" },
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe("GET /api/knowledge-bases/:id", () => {
    test("gets a knowledge base by ID", async () => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "Fetch KB",
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/knowledge-bases/${kb.id}`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.id).toBe(kb.id);
      expect(body.name).toBe("Fetch KB");
    });

    test("returns 404 for non-existent knowledge base", async () => {
      const response = await app.inject({
        method: "GET",
        url: `/api/knowledge-bases/${crypto.randomUUID()}`,
      });

      expect(response.statusCode).toBe(404);
    });

    test("returns 404 for knowledge base in another organization", async ({
      makeOrganization,
    }) => {
      const otherOrg = await makeOrganization();
      const kb = await KnowledgeBaseModel.create({
        organizationId: otherOrg.id,
        name: "Other Org KB",
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/knowledge-bases/${kb.id}`,
      });

      expect(response.statusCode).toBe(404);
    });
  });

  describe("GET /api/connectors/:id/documents", () => {
    test("lists documents for a connector with pagination metadata", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Connector Docs",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://connector-docs.atlassian.net",
          isCloud: true,
          projectKey: "CD",
        },
      });
      const otherConnector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Other Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://other-connector.atlassian.net",
          isCloud: true,
          projectKey: "OC",
        },
      });

      await KbDocumentModel.create({
        organizationId,
        sourceId: "connector-doc-1",
        connectorId: connector.id,
        title: "Connector Alpha",
        content: "alpha",
        contentHash: "hash-connector-alpha",
        acl: ["org:*"],
      });
      await KbDocumentModel.create({
        organizationId,
        sourceId: "connector-doc-2",
        connectorId: connector.id,
        title: "Connector Beta",
        content: "beta",
        contentHash: "hash-connector-beta",
        acl: ["org:*"],
      });
      await KbDocumentModel.create({
        organizationId,
        sourceId: "other-connector-doc",
        connectorId: otherConnector.id,
        title: "Other Connector Doc",
        content: "other",
        contentHash: "hash-other-connector",
        acl: ["org:*"],
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/documents?limit=1&offset=0`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        data: Array<{ connectorId: string; connectorType: string }>;
        pagination: { total: number; hasNext: boolean };
      };
      expect(body.data).toHaveLength(1);
      expect(body.data[0]).toMatchObject({
        connectorId: connector.id,
        connectorType: "jira",
      });
      expect(body.data[0]).not.toHaveProperty("content");
      expect(body.pagination.total).toBe(2);
      expect(body.pagination.hasNext).toBe(true);
    });

    test("filters connector documents by title search", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Search Connector Docs",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://connector-search.atlassian.net",
          isCloud: true,
          projectKey: "CS",
        },
      });

      await KbDocumentModel.create({
        organizationId,
        sourceId: "connector-search-1",
        connectorId: connector.id,
        title: "Roadmap Planning",
        content: "roadmap",
        contentHash: "hash-roadmap",
        acl: ["org:*"],
      });
      await KbDocumentModel.create({
        organizationId,
        sourceId: "connector-search-2",
        connectorId: connector.id,
        title: "Release Notes",
        content: "release",
        contentHash: "hash-connector-release",
        acl: ["org:*"],
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/documents?limit=20&offset=0&search=roadmap`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        data: Array<{ title: string }>;
        pagination: { total: number };
      };
      expect(body.pagination.total).toBe(1);
      expect(body.data.map((doc) => doc.title)).toEqual(["Roadmap Planning"]);
    });

    test("filters connector documents by upstream group across both ACL forms", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Group Filter Docs",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://connector-group.atlassian.net",
          isCloud: true,
          projectKey: "GF",
        },
      });
      const token = buildGroupToken({
        connectorType: "jira",
        groupId: "eng",
      });

      // Container-indirected form: the group grant lives on the container row.
      await KbContainerAclModel.upsertMany([
        {
          organizationId,
          connectorId: connector.id,
          containerKey: "project:GF",
          acl: [token],
        },
        {
          organizationId,
          connectorId: connector.id,
          containerKey: "project:OTHER",
          acl: ["org:*"],
        },
      ]);
      await KbDocumentModel.create({
        organizationId,
        sourceId: "group-doc-1",
        connectorId: connector.id,
        title: "Granted via container",
        content: "a",
        contentHash: "hash-group-1",
        acl: [`container:${connector.id}:project:GF`],
        containerKey: "project:GF",
      });
      // Legacy materialized form: the group token sits on the document ACL.
      await KbDocumentModel.create({
        organizationId,
        sourceId: "group-doc-2",
        connectorId: connector.id,
        title: "Granted directly",
        content: "b",
        contentHash: "hash-group-2",
        acl: [token],
      });
      await KbDocumentModel.create({
        organizationId,
        sourceId: "group-doc-3",
        connectorId: connector.id,
        title: "Not granted",
        content: "c",
        contentHash: "hash-group-3",
        acl: [`container:${connector.id}:project:OTHER`],
        containerKey: "project:OTHER",
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/documents?limit=20&offset=0&group=eng`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        data: Array<{ title: string }>;
        pagination: { total: number };
      };
      expect(body.pagination.total).toBe(2);
      expect(body.data.map((doc) => doc.title).sort()).toEqual([
        "Granted directly",
        "Granted via container",
      ]);
    });
  });

  describe("GET /api/connectors/:id/documents/:docId", () => {
    test("gets a single connector document including content", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Connector Doc Detail",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://connector-detail.atlassian.net",
          isCloud: true,
          projectKey: "CDD",
        },
      });
      const document = await KbDocumentModel.create({
        organizationId,
        sourceId: "connector-detail-doc",
        connectorId: connector.id,
        title: "Connector Detail",
        content: "connector detail content",
        contentHash: "hash-connector-detail",
        acl: ["org:*"],
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/documents/${document.id}`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        id: document.id,
        content: "connector detail content",
        connectorType: "jira",
      });
    });

    test("returns 404 when document belongs to another connector", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Connector Detail A",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://connector-detail-a.atlassian.net",
          isCloud: true,
          projectKey: "CDA",
        },
      });
      const otherConnector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Connector Detail B",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://connector-detail-b.atlassian.net",
          isCloud: true,
          projectKey: "CDB",
        },
      });
      const otherDocument = await KbDocumentModel.create({
        organizationId,
        sourceId: "other-detail-doc",
        connectorId: otherConnector.id,
        title: "Other Detail",
        content: "other detail content",
        contentHash: "hash-other-detail",
        acl: ["org:*"],
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/documents/${otherDocument.id}`,
      });

      expect(response.statusCode).toBe(404);
    });
  });

  describe("DELETE /api/connectors/:id/documents/:docId", () => {
    test("deletes a connector document and cascades to chunks", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Connector Delete Docs",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://connector-delete.atlassian.net",
          isCloud: true,
          projectKey: "CDD",
        },
      });
      const document = await KbDocumentModel.create({
        organizationId,
        sourceId: "connector-delete-doc",
        connectorId: connector.id,
        title: "Delete Connector Doc",
        content: "delete connector content",
        contentHash: "hash-delete-connector",
        acl: ["org:*"],
      });
      await KbChunkModel.insertMany([
        {
          documentId: document.id,
          content: "connector delete chunk",
          chunkIndex: 0,
          acl: ["org:*"],
        },
      ]);

      const response = await app.inject({
        method: "DELETE",
        url: `/api/connectors/${connector.id}/documents/${document.id}`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ success: true });
      expect(await KbDocumentModel.findById(document.id)).toBeNull();
      expect(await KbChunkModel.findByDocument(document.id)).toEqual([]);
    });

    test("updates the connector's document total shown on its page", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        {
          access: "org",
        },
      );
      const documents = await Promise.all(
        ["first", "second"].map((name) =>
          KbDocumentModel.create({
            organizationId,
            sourceId: `total-${name}`,
            connectorId: connector.id,
            title: name,
            content: name,
            contentHash: `hash-total-${name}`,
          }),
        ),
      );
      const totalOnPage = async () =>
        (
          await app.inject({
            method: "GET",
            url: `/api/connectors/${connector.id}`,
          })
        ).json().totalDocsIngested;
      expect(await totalOnPage()).toBe(2);

      await app.inject({
        method: "DELETE",
        url: `/api/connectors/${connector.id}/documents/${documents[0].id}`,
      });

      expect(await totalOnPage()).toBe(1);
    });
  });

  describe("POST /api/connectors/:id/force-resync", () => {
    test("stores zero documents for the connector it empties", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      await MemberModel.updateRole(user.id, organizationId, ADMIN_ROLE_NAME);
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(kb.id, organizationId);
      await KbDocumentModel.create({
        organizationId,
        sourceId: "resync-total",
        connectorId: connector.id,
        title: "resync",
        content: "resync",
        contentHash: "hash-resync-total",
      });
      const totalOnPage = async () =>
        (
          await app.inject({
            method: "GET",
            url: `/api/connectors/${connector.id}`,
          })
        ).json().totalDocsIngested;
      expect(await totalOnPage()).toBe(1);

      const response = await app.inject({
        method: "POST",
        url: `/api/connectors/${connector.id}/force-resync`,
      });

      expect(response.statusCode).toBe(200);
      expect(await totalOnPage()).toBe(0);
    });
  });

  describe("GET /api/knowledge-bases", () => {
    test("lists knowledge bases with pagination", async () => {
      await KnowledgeBaseModel.create({ organizationId, name: "KB A" });
      await KnowledgeBaseModel.create({ organizationId, name: "KB B" });

      const response = await app.inject({
        method: "GET",
        url: "/api/knowledge-bases?limit=50&offset=0",
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toHaveProperty("data");
      expect(body).toHaveProperty("pagination");
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.data.length).toBeGreaterThanOrEqual(2);

      const names = body.data.map((kb: { name: string }) => kb.name);
      expect(names).toContain("KB A");
      expect(names).toContain("KB B");

      expect(body.pagination).toHaveProperty("total");
      expect(body.pagination).toHaveProperty("currentPage");
      expect(body.pagination).toHaveProperty("totalPages");
      expect(body.pagination).toHaveProperty("hasNext");
      expect(body.pagination).toHaveProperty("hasPrev");
    });

    test("respects pagination limits", async () => {
      await KnowledgeBaseModel.create({ organizationId, name: "Page KB 1" });
      await KnowledgeBaseModel.create({ organizationId, name: "Page KB 2" });
      await KnowledgeBaseModel.create({ organizationId, name: "Page KB 3" });

      const response = await app.inject({
        method: "GET",
        url: "/api/knowledge-bases?limit=2&offset=0",
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.data.length).toBe(2);
      expect(body.pagination.total).toBeGreaterThanOrEqual(3);
      expect(body.pagination.hasNext).toBe(true);
    });

    test("does not return knowledge bases from other organizations", async ({
      makeOrganization,
    }) => {
      const otherOrg = await makeOrganization();
      await KnowledgeBaseModel.create({
        organizationId: otherOrg.id,
        name: "Other Org KB",
      });
      await KnowledgeBaseModel.create({
        organizationId,
        name: "My KB",
      });

      const response = await app.inject({
        method: "GET",
        url: "/api/knowledge-bases?limit=50&offset=0",
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      const names = body.data.map((kb: { name: string }) => kb.name);
      expect(names).toContain("My KB");
      expect(names).not.toContain("Other Org KB");
    });

    test("includes connector summaries in list response", async () => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "KB With Connector",
      });
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Listed Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });
      await KnowledgeBaseConnectorModel.assignToKnowledgeBase(
        connector.id,
        kb.id,
      );

      const response = await app.inject({
        method: "GET",
        url: "/api/knowledge-bases?limit=50&offset=0",
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      const kbResult = body.data.find(
        (item: { id: string }) => item.id === kb.id,
      );
      expect(kbResult).toBeDefined();
      expect(kbResult.connectors).toHaveLength(1);
      expect(kbResult.connectors[0].name).toBe("Listed Connector");
      expect(kbResult.connectors[0].connectorType).toBe("jira");
    });

    test("counts each knowledge base's live agents, with or without the agent list", async ({
      makeAgent,
      makeOrganization,
    }) => {
      const used = await KnowledgeBaseModel.create({
        organizationId,
        name: "Used KB",
      });
      const unused = await KnowledgeBaseModel.create({
        organizationId,
        name: "Unused KB",
      });
      const live = [
        await makeAgent({ organizationId }),
        await makeAgent({ organizationId }),
      ];
      const deleted = await makeAgent({ organizationId });
      const elsewhere = await makeAgent({
        organizationId: (await makeOrganization()).id,
      });
      for (const agent of [...live, deleted, elsewhere]) {
        await AgentKnowledgeBaseModel.assign(agent.id, used.id);
      }
      await AgentModel.delete(deleted.id);

      type Row = {
        id: string;
        assignedAgents: { id: string }[];
        assignedAgentCount: number;
      };
      const rowsOf = async (query: string): Promise<Map<string, Row>> => {
        const response = await app.inject({
          method: "GET",
          url: `/api/knowledge-bases?limit=50&offset=0${query}`,
        });
        expect(response.statusCode).toBe(200);
        return new Map(
          response.json().data.map((kb: Row) => [kb.id, kb] as const),
        );
      };

      const full = await rowsOf("");
      expect(
        full
          .get(used.id)
          ?.assignedAgents.map((agent) => agent.id)
          .sort(),
      ).toEqual(live.map((agent) => agent.id).sort());
      expect(full.get(used.id)?.assignedAgentCount).toBe(2);

      const slim = await rowsOf("&includeAssignedAgents=false");
      expect(slim.get(used.id)).toMatchObject({
        assignedAgents: [],
        assignedAgentCount: 2,
      });
      expect(slim.get(unused.id)).toMatchObject({
        assignedAgents: [],
        assignedAgentCount: 0,
      });
    });

    test("ids returns exactly those knowledge bases and composes with search", async () => {
      const alpha = await KnowledgeBaseModel.create({
        organizationId,
        name: "Alpha docs",
      });
      const beta = await KnowledgeBaseModel.create({
        organizationId,
        name: "Beta docs",
      });
      await KnowledgeBaseModel.create({ organizationId, name: "Gamma docs" });

      const byIds = await app.inject({
        method: "GET",
        url: `/api/knowledge-bases?limit=50&offset=0&ids=${alpha.id},${beta.id}`,
      });
      expect(byIds.statusCode).toBe(200);
      expect(
        byIds
          .json()
          .data.map((kb: { id: string }) => kb.id)
          .sort(),
      ).toEqual([alpha.id, beta.id].sort());
      expect(byIds.json().pagination.total).toBe(2);

      const searched = await app.inject({
        method: "GET",
        url: `/api/knowledge-bases?limit=50&offset=0&ids=${alpha.id},${beta.id}&search=Beta`,
      });
      expect(searched.json().data.map((kb: { id: string }) => kb.id)).toEqual([
        beta.id,
      ]);

      // The requested rows come back together; page size does not split them.
      const onePage = await app.inject({
        method: "GET",
        url: `/api/knowledge-bases?limit=1&offset=1&ids=${alpha.id},${beta.id}`,
      });
      expect(onePage.json().data).toHaveLength(2);

      // An empty list asks for no rows, not for every row.
      const none = await app.inject({
        method: "GET",
        url: "/api/knowledge-bases?limit=50&offset=0&ids=",
      });
      expect(none.statusCode).toBe(200);
      expect(none.json().data).toEqual([]);
      expect(none.json().pagination.total).toBe(0);
    });
  });

  describe("PUT /api/knowledge-bases/:id", () => {
    test("updates a knowledge base name", async () => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "Original Name",
      });

      const response = await app.inject({
        method: "PUT",
        url: `/api/knowledge-bases/${kb.id}`,
        payload: { name: "Updated Name" },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.id).toBe(kb.id);
      expect(body.name).toBe("Updated Name");
    });

    test("persists updates across reads", async () => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "Before Update",
      });

      await app.inject({
        method: "PUT",
        url: `/api/knowledge-bases/${kb.id}`,
        payload: { name: "After Update" },
      });

      const getResponse = await app.inject({
        method: "GET",
        url: `/api/knowledge-bases/${kb.id}`,
      });

      expect(getResponse.statusCode).toBe(200);
      expect(getResponse.json().name).toBe("After Update");
    });

    test("returns 404 for non-existent knowledge base", async () => {
      const response = await app.inject({
        method: "PUT",
        url: `/api/knowledge-bases/${crypto.randomUUID()}`,
        payload: { name: "Nope" },
      });

      expect(response.statusCode).toBe(404);
    });
  });

  describe("DELETE /api/knowledge-bases/:id", () => {
    test("deletes a knowledge base", async () => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "To Delete",
      });

      const response = await app.inject({
        method: "DELETE",
        url: `/api/knowledge-bases/${kb.id}`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().success).toBe(true);
    });

    test("returns 404 on re-fetch after deletion", async () => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "Delete Then Fetch",
      });

      await app.inject({
        method: "DELETE",
        url: `/api/knowledge-bases/${kb.id}`,
      });

      const getResponse = await app.inject({
        method: "GET",
        url: `/api/knowledge-bases/${kb.id}`,
      });

      expect(getResponse.statusCode).toBe(404);
    });

    test("re-deleting an already-deleted knowledge base returns 404", async () => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "Delete Twice",
      });

      await app.inject({
        method: "DELETE",
        url: `/api/knowledge-bases/${kb.id}`,
      });

      // Soft delete keeps the row, so the second delete must still read as a
      // 404 — same as the hard delete it replaced, not a silent success.
      const second = await app.inject({
        method: "DELETE",
        url: `/api/knowledge-bases/${kb.id}`,
      });

      expect(second.statusCode).toBe(404);
    });

    test("assigning a connector to a deleted knowledge base returns 404", async () => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "Deleted Assign Target",
      });
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Orphan Assigner",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://example.atlassian.net",
          isCloud: true,
          projectKey: "AS",
        },
      });

      await app.inject({
        method: "DELETE",
        url: `/api/knowledge-bases/${kb.id}`,
      });

      const response = await app.inject({
        method: "POST",
        url: `/api/connectors/${connector.id}/knowledge-bases`,
        payload: { knowledgeBaseIds: [kb.id] },
      });

      expect(response.statusCode).toBe(404);
      expect(
        await KnowledgeBaseConnectorModel.getKnowledgeBaseIds(connector.id),
      ).toEqual([]);
    });

    test("returns 404 for non-existent knowledge base", async () => {
      const response = await app.inject({
        method: "DELETE",
        url: `/api/knowledge-bases/${crypto.randomUUID()}`,
      });

      expect(response.statusCode).toBe(404);
    });
  });

  // ===== Connector Routes (read-only, no secretManager/taskQueueService) =====

  describe("GET /api/connectors/:id", () => {
    test("gets a connector by ID", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Get Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.id).toBe(connector.id);
      expect(body.name).toBe("Get Connector");
      expect(body.connectorType).toBe("jira");
      expect(body).toHaveProperty("totalDocsIngested");
    });

    test("returns a connector whose persisted config predates the current schema", async () => {
      const persistedConfig = {
        type: "retired_connector",
        endpoint: "https://connector.example.test",
      } as unknown as ConnectorConfig;
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Connector with legacy config",
        connectorType: "jira",
        config: persistedConfig,
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        id: connector.id,
        config: persistedConfig,
      });
    });

    test("returns 404 for non-existent connector", async () => {
      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${crypto.randomUUID()}`,
      });

      expect(response.statusCode).toBe(404);
    });

    test("returns 404 for connector in another organization", async ({
      makeOrganization,
    }) => {
      const otherOrg = await makeOrganization();
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId: otherOrg.id,
        name: "Other Org Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://other.atlassian.net",
          isCloud: true,
          projectKey: "OTHER",
        },
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}`,
      });

      expect(response.statusCode).toBe(404);
    });
  });

  describe("POST /api/connectors", () => {
    test("requires Salesforce OAuth configuration and stores its secret outside the config", async () => {
      const oauthConfig = {
        type: "salesforce",
        authMethod: "oauth_client_credentials",
        loginUrl: "https://example.my.salesforce.com",
        clientId: "consumer-key",
      };
      for (const invalidConfig of [
        { type: "salesforce" },
        { type: "salesforce", authMethod: "soap_legacy" },
        { ...oauthConfig, clientId: "" },
        { ...oauthConfig, loginUrl: "https://test.salesforce.com" },
      ]) {
        const result = await app.inject({
          method: "POST",
          url: "/api/connectors",
          payload: {
            name: "Salesforce",
            connectorType: "salesforce",
            config: invalidConfig,
            credentials: { apiToken: "consumer-secret" },
          },
        });
        expect(result.statusCode).toBe(400);
      }
      const missingSecret = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "Salesforce",
          connectorType: "salesforce",
          config: oauthConfig,
          credentials: { apiToken: " " },
        },
      });
      expect(missingSecret.statusCode).toBe(400);
      const created = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "Salesforce",
          connectorType: "salesforce",
          config: oauthConfig,
          credentials: { apiToken: "consumer-secret" },
        },
      });
      expect(created.statusCode).toBe(200);
      expect(created.json().config).toMatchObject(oauthConfig);
      expect(JSON.stringify(created.json())).not.toContain("consumer-secret");
      const stored = await KnowledgeBaseConnectorModel.findById(
        created.json().id,
      );
      expect(
        (await secretManager().getSecret(stored?.secretId ?? ""))?.secret,
      ).toMatchObject({ apiToken: "consumer-secret" });
    });

    test("refuses the retired visibility and teamIds fields on create", async () => {
      // Who can reach a new connector is its initial grants alone; the old
      // sharing fields are refused rather than silently dropped.
      const response = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "Retired Fields Connector",
          connectorType: "jira",
          visibility: "team-scoped",
          teamIds: [crypto.randomUUID()],
          config: {
            type: "jira",
            jiraBaseUrl: "https://test.atlassian.net",
            isCloud: true,
            projectKey: "TEST",
          },
          credentials: {
            email: "user@example.com",
            apiToken: "token",
          },
        },
      });

      expect(response.statusCode).toBe(400);
      expect(
        await KnowledgeBaseConnectorModel.findByOrganization({
          organizationId,
        }),
      ).toHaveLength(0);
    });

    test("rejects an M-Files connector while its beta gate is off", async () => {
      config.kb.mfilesConnectorEnabled = false;
      const response = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "M-Files Vault",
          connectorType: "mfiles",
          config: {
            type: "mfiles",
            baseUrl: "https://mfiles.example.com/m-files",
            vaultGuid: "{11111111-2222-3333-4444-555555555555}",
          },
          credentials: { email: "svc-archestra", apiToken: "vault-password" },
        },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json().error.message).toContain(
        "The M-Files connector is not enabled",
      );
    });

    test("rejects a connector type the organization turned off", async () => {
      await OrganizationModel.patch(organizationId, {
        knowledgeConnectorOverrides: { jira: { hidden: true } },
      });

      const response = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "Blocked Jira",
          connectorType: "jira",
          config: {
            type: "jira",
            jiraBaseUrl: "https://test.atlassian.net",
            isCloud: true,
            projectKey: "TEST",
          },
          credentials: { email: "user@example.com", apiToken: "token" },
        },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json().error.message).toContain("Jira");
      expect(response.json().error.message).toContain("turned off");
    });

    test("still creates connectors of types left switched on", async () => {
      await OrganizationModel.patch(organizationId, {
        knowledgeConnectorOverrides: { jira: { hidden: true } },
      });

      const response = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "Allowed GitHub",
          connectorType: "github",
          config: {
            type: "github",
            githubUrl: "https://api.github.com",
            owner: "test-org",
            authMethod: "pat",
          },
          credentials: { apiToken: "ghp_token" },
        },
      });

      expect(response.statusCode).toBe(200);
    });

    test("rejects the M-Files Application Account auth method while its gate is off", async () => {
      config.kb.mfilesConnectorEnabled = true;
      config.kb.mfilesOauthEnabled = false;
      const response = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "M-Files Vault",
          connectorType: "mfiles",
          config: {
            type: "mfiles",
            baseUrl: "https://mfiles.example.com/m-files",
            vaultGuid: "{11111111-2222-3333-4444-555555555555}",
            authMethod: "oauth_client_credentials",
            oauthTokenEndpoint: "https://login.example.com/oauth2/v2.0/token",
            oauthAuthConfig: "Entra ID",
          },
          credentials: { email: "client-id", apiToken: "client-secret" },
        },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json().error.message).toContain(
        "Application Account authentication method is not enabled",
      );
    });

    test("rejects switching an M-Files connector to the Application Account method while its gate is off", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      config.kb.mfilesConnectorEnabled = true;
      config.kb.mfilesOauthEnabled = false;
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        {
          connectorType: "mfiles",
          config: {
            type: "mfiles",
            baseUrl: "https://mfiles.example.com/m-files",
            vaultGuid: "{11111111-2222-3333-4444-555555555555}",
            authMethod: "mfiles_password_token",
          },
        },
      );

      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: {
          config: {
            type: "mfiles",
            baseUrl: "https://mfiles.example.com/m-files",
            vaultGuid: "{11111111-2222-3333-4444-555555555555}",
            authMethod: "oauth_client_credentials",
            oauthTokenEndpoint: "https://login.example.com/oauth2/v2.0/token",
            oauthAuthConfig: "Entra ID",
          },
        },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json().error.message).toContain(
        "Application Account authentication method is not enabled",
      );
    });

    test("keeps editing an M-Files connector that already uses the Application Account method", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      config.kb.mfilesConnectorEnabled = true;
      config.kb.mfilesOauthEnabled = false;
      const oauthConfig = {
        type: "mfiles",
        baseUrl: "https://mfiles.example.com/m-files",
        vaultGuid: "{11111111-2222-3333-4444-555555555555}",
        authMethod: "oauth_client_credentials",
        oauthTokenEndpoint: "https://login.example.com/oauth2/v2.0/token",
        oauthAuthConfig: "Entra ID",
      } as const;
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        { connectorType: "mfiles", config: oauthConfig },
      );

      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: { name: "Renamed Vault", config: oauthConfig },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().name).toBe("Renamed Vault");
    });

    test("rejects auto-sync-permissions connector creation without enterprise license", async () => {
      const original = config.enterpriseFeatures.knowledgeBase;
      Object.defineProperty(config.enterpriseFeatures, "knowledgeBase", {
        value: false,
        writable: true,
        configurable: true,
      });
      enterpriseTier.setUserCountForTesting(9999);
      try {
        const response = await app.inject({
          method: "POST",
          url: "/api/connectors",
          payload: {
            name: "Auto-sync Connector",
            connectorType: "jira",
            syncPermissionsFromSource: true,
            config: {
              type: "jira",
              jiraBaseUrl: "https://test.atlassian.net",
              isCloud: true,
              projectKey: "TEST",
            },
            credentials: { email: "user@example.com", apiToken: "token" },
          },
        });

        expect(response.statusCode).toBe(403);
        expect(response.json().error.message).toContain(
          "Auto-sync-permissions connectors require an enterprise license",
        );
      } finally {
        Object.defineProperty(config.enterpriseFeatures, "knowledgeBase", {
          value: original,
          writable: true,
          configurable: true,
        });
        enterpriseTier.setUserCountForTesting(0);
      }
    });

    test("rejects auto-sync-permissions for a supported connector type when the knowledge-base tier is inactive", async () => {
      // github IS a permission-sync connector, so the 403 here proves the tier
      // gate (not the connector-type gate) is what blocks the request.
      const original = config.enterpriseFeatures.knowledgeBase;
      Object.defineProperty(config.enterpriseFeatures, "knowledgeBase", {
        value: false,
        writable: true,
        configurable: true,
      });
      enterpriseTier.setUserCountForTesting(9999);
      try {
        const response = await app.inject({
          method: "POST",
          url: "/api/connectors",
          payload: {
            name: "Auto-sync GitHub Connector",
            connectorType: "github",
            syncPermissionsFromSource: true,
            config: {
              type: "github",
              githubUrl: "https://api.github.com",
              owner: "test-org",
              authMethod: "pat",
            },
            credentials: { apiToken: "ghp_token" },
          },
        });

        expect(response.statusCode).toBe(403);
        expect(response.json().error.message).toContain(
          "Auto-sync-permissions connectors require an enterprise license",
        );
      } finally {
        Object.defineProperty(config.enterpriseFeatures, "knowledgeBase", {
          value: original,
          writable: true,
          configurable: true,
        });
        enterpriseTier.setUserCountForTesting(0);
      }
    });

    test("stores optional web crawler basic auth as a connector secret", async () => {
      const config = {
        type: "web_crawler",
        startUrl: "http://127.0.0.1:1/",
        allowPrivateNetwork: true,
      };
      const anonymous = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: { name: "Public site", connectorType: "web_crawler", config },
      });
      expect(anonymous.statusCode).toBe(200);
      expect(anonymous.json().secretId).toBeNull();

      const withAuth = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "Protected site",
          connectorType: "web_crawler",
          config,
          credentials: { email: "crawler", apiToken: "site-password" },
        },
      });
      expect(withAuth.statusCode).toBe(200);
      expect(JSON.stringify(withAuth.json())).not.toContain("site-password");
      expect(withAuth.json().config).not.toHaveProperty("username");
      expect(
        (await secretManager().getSecret(withAuth.json().secretId))?.secret,
      ).toEqual({ email: "crawler", apiToken: "site-password" });

      for (const credentials of [
        { apiToken: "password-without-username" },
        { email: "user:name", apiToken: "password" },
      ]) {
        const rejected = await app.inject({
          method: "POST",
          url: "/api/connectors",
          payload: {
            name: "Invalid auth",
            connectorType: "web_crawler",
            config,
            credentials,
          },
        });
        expect(rejected.statusCode).toBe(400);
      }
    });

    test("rejects auto-sync-permissions for a connector type that does not support it", async () => {
      // A crawled site has no upstream ACL to mirror, so web_crawler is the
      // stable stand-in here: connectors gaining permission sync one by one
      // never turn this case green by accident.
      const response = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "Auto-sync Web Crawler",
          connectorType: "web_crawler",
          syncPermissionsFromSource: true,
          config: { type: "web_crawler", startUrl: "https://example.com" },
          credentials: { apiToken: "token" },
        },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toContain(
        "Auto-sync permissions is not supported for web_crawler connectors",
      );
    });

    test("answers 400 for a web crawler origin that is not a URL", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "Web Crawler",
          connectorType: "web_crawler",
          config: {
            type: "web_crawler",
            startUrl: "https://example.com",
            allowedOrigins: ["not a url"],
          },
        },
      });

      expect(response.statusCode).toBe(400);
    });

    test("allows connector creators to enable permission sync", async () => {
      // The member's ordinary connector create permission is sufficient.
      await MemberModel.updateRole(user.id, organizationId, "member");
      const response = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "Member Auto-sync",
          connectorType: "github",
          syncPermissionsFromSource: true,
          config: {
            type: "github",
            githubUrl: "https://api.github.com",
            owner: "test-org",
            authMethod: "pat",
          },
          credentials: { apiToken: "ghp_token" },
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().syncPermissionsFromSource).toBe(true);
    });

    test("allows an admin to create an auto-sync-permissions connector", async () => {
      await MemberModel.updateRole(user.id, organizationId, ADMIN_ROLE_NAME);
      const response = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "Admin Auto-sync",
          connectorType: "github",
          syncPermissionsFromSource: true,
          config: {
            type: "github",
            githubUrl: "https://api.github.com",
            owner: "test-org",
            authMethod: "pat",
          },
          credentials: { apiToken: "ghp_token" },
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().syncPermissionsFromSource).toBe(true);
    });

    test("creates a perforce connector and normalizes depot paths", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "Docs Depot",
          connectorType: "perforce",
          config: {
            type: "perforce",
            serverUrl: "https://perforce.example.com:8080",
            depotPaths: ["//depot/docs/...", "//stream/main/specs/"],
            fileTypes: [".md", ".yaml"],
          },
          credentials: {
            email: "svc-knowledge",
            apiToken: "perforce-ticket",
          },
        },
      });

      expect(response.statusCode).toBe(200);
      const connector = response.json();
      expect(connector.connectorType).toBe("perforce");
      expect(connector.config).toMatchObject({
        type: "perforce",
        serverUrl: "https://perforce.example.com:8080",
        depotPaths: ["//depot/docs", "//stream/main/specs"],
      });

      const stored = await KnowledgeBaseConnectorModel.findById(connector.id);
      expect(stored?.config).toMatchObject({
        depotPaths: ["//depot/docs", "//stream/main/specs"],
      });
    });

    test("persists an explicit permission-sync interval and defaults it otherwise", async () => {
      const withInterval = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "Interval Depot",
          connectorType: "perforce",
          config: {
            type: "perforce",
            serverUrl: "https://perforce.example.com:8080",
            depotPaths: ["//depot/docs"],
          },
          credentials: { email: "svc-knowledge", apiToken: "ticket" },
          permissionSyncIntervalSeconds: 6 * 60 * 60,
        },
      });
      expect(withInterval.statusCode).toBe(200);
      expect(withInterval.json().permissionSyncIntervalSeconds).toBe(
        6 * 60 * 60,
      );

      const withoutInterval = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "Default Interval Depot",
          connectorType: "perforce",
          config: {
            type: "perforce",
            serverUrl: "https://perforce.example.com:8080",
            depotPaths: ["//depot/specs"],
          },
          credentials: { email: "svc-knowledge", apiToken: "ticket" },
        },
      });
      expect(withoutInterval.statusCode).toBe(200);
      expect(withoutInterval.json().permissionSyncIntervalSeconds).toBe(
        30 * 60,
      );
    });

    test("rejects a permission-sync interval below the 15-minute floor", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "Too Frequent",
          connectorType: "perforce",
          config: {
            type: "perforce",
            serverUrl: "https://perforce.example.com:8080",
            depotPaths: ["//depot/docs"],
          },
          credentials: { email: "svc-knowledge", apiToken: "ticket" },
          permissionSyncIntervalSeconds: 60,
        },
      });
      expect(response.statusCode).toBe(400);
    });

    test("accepts interval 0 — follow the documents sync schedule", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "Follows Documents Schedule",
          connectorType: "perforce",
          config: {
            type: "perforce",
            serverUrl: "https://perforce.example.com:8080",
            depotPaths: ["//depot/docs"],
          },
          credentials: { email: "svc-knowledge", apiToken: "ticket" },
          permissionSyncIntervalSeconds:
            PERMISSION_SYNC_FOLLOW_DOCUMENTS_SCHEDULE,
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().permissionSyncIntervalSeconds).toBe(
        PERMISSION_SYNC_FOLLOW_DOCUMENTS_SCHEDULE,
      );
    });

    test("rejects perforce depot paths containing revision metacharacters", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "Bad Depot",
          connectorType: "perforce",
          config: {
            type: "perforce",
            serverUrl: "https://perforce.example.com:8080",
            depotPaths: ["//depot/docs@123"],
          },
          credentials: {
            email: "svc-knowledge",
            apiToken: "perforce-ticket",
          },
        },
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe("GET /api/connectors", () => {
    test("returns each connector's document total", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      await MemberModel.updateRole(user.id, organizationId, ADMIN_ROLE_NAME);
      const kb = await makeKnowledgeBase(organizationId);
      const withDocuments = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
      );
      const empty = await makeKnowledgeBaseConnector(kb.id, organizationId);
      for (const name of ["one", "two", "three"]) {
        await KbDocumentModel.create({
          organizationId,
          sourceId: `list-total-${name}`,
          connectorId: withDocuments.id,
          title: name,
          content: name,
          contentHash: `hash-list-total-${name}`,
        });
      }

      const list = await app.inject({
        method: "GET",
        url: "/api/connectors?limit=50&offset=0",
      });

      expect(list.statusCode).toBe(200);
      const totals = new Map(
        list
          .json()
          .data.map((c: { id: string; totalDocsIngested: number }) => [
            c.id,
            c.totalDocsIngested,
          ]),
      );
      expect(totals.get(withDocuments.id)).toBe(3);
      expect(totals.get(empty.id)).toBe(0);
    });

    test("counts each connector's live agents, with or without the agent list", async ({
      makeAgent,
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      await MemberModel.updateRole(user.id, organizationId, ADMIN_ROLE_NAME);
      const kb = await makeKnowledgeBase(organizationId);
      const used = await makeKnowledgeBaseConnector(kb.id, organizationId);
      const unused = await makeKnowledgeBaseConnector(kb.id, organizationId);
      const live = await makeAgent({ organizationId });
      const deleted = await makeAgent({ organizationId });
      await AgentConnectorAssignmentModel.assign(live.id, used.id);
      await AgentConnectorAssignmentModel.assign(deleted.id, used.id);
      await AgentModel.delete(deleted.id);

      const rowsOf = async (query: string) => {
        const response = await app.inject({
          method: "GET",
          url: `/api/connectors?limit=50&offset=0${query}`,
        });
        expect(response.statusCode).toBe(200);
        return new Map(
          response
            .json()
            .data.map(
              (connector: {
                id: string;
                assignedAgents: { id: string }[];
                assignedAgentCount: number;
              }) => [connector.id, connector],
            ),
        );
      };

      const full = await rowsOf("");
      expect(full.get(used.id)).toMatchObject({
        assignedAgents: [expect.objectContaining({ id: live.id })],
        assignedAgentCount: 1,
      });

      const slim = await rowsOf("&includeAssignedAgents=false");
      expect(slim.get(used.id)).toMatchObject({
        assignedAgents: [],
        assignedAgentCount: 1,
      });
      expect(slim.get(unused.id)).toMatchObject({ assignedAgentCount: 0 });
    });

    test("ids returns exactly those connectors", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      await MemberModel.updateRole(user.id, organizationId, ADMIN_ROLE_NAME);
      const kb = await makeKnowledgeBase(organizationId);
      const wanted = await makeKnowledgeBaseConnector(kb.id, organizationId);
      await makeKnowledgeBaseConnector(kb.id, organizationId);

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors?limit=50&offset=0&ids=${wanted.id}`,
      });

      expect(response.statusCode).toBe(200);
      expect(
        response.json().data.map((connector: { id: string }) => connector.id),
      ).toEqual([wanted.id]);
      expect(response.json().pagination.total).toBe(1);

      // An empty list asks for no rows, not for every row.
      const none = await app.inject({
        method: "GET",
        url: "/api/connectors?limit=50&offset=0&ids=",
      });
      expect(none.statusCode).toBe(200);
      expect(none.json().data).toEqual([]);
      expect(none.json().pagination.total).toBe(0);
    });

    test("shows permission-sync connectors to members with connector grants", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      await MemberModel.updateRole(user.id, organizationId, "member");
      const kb = await makeKnowledgeBase(organizationId);
      const autoSync = await makeKnowledgeBaseConnector(kb.id, organizationId, {
        connectorType: "github",
        syncPermissionsFromSource: true,
        access: "org",
      });
      const orgWide = await makeKnowledgeBaseConnector(kb.id, organizationId, {
        access: "org",
      });

      const list = await app.inject({
        method: "GET",
        url: "/api/connectors?limit=50&offset=0",
      });
      expect(list.statusCode).toBe(200);
      const listedIds = list.json().data.map((c: { id: string }) => c.id);
      expect(listedIds).toContain(orgWide.id);
      expect(listedIds).toContain(autoSync.id);

      // The same grant reaches the detail and document surfaces.
      const detail = await app.inject({
        method: "GET",
        url: `/api/connectors/${autoSync.id}`,
      });
      expect(detail.statusCode).toBe(200);
      const documents = await app.inject({
        method: "GET",
        url: `/api/connectors/${autoSync.id}/documents`,
      });
      expect(documents.statusCode).toBe(200);
      const update = await app.inject({
        method: "PUT",
        url: `/api/connectors/${autoSync.id}`,
        payload: { name: "renamed" },
      });
      expect(update.statusCode).toBe(404);
    });

    test("shows auto-sync-permissions connectors to knowledgeSource admins", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      await MemberModel.updateRole(user.id, organizationId, ADMIN_ROLE_NAME);
      const kb = await makeKnowledgeBase(organizationId);
      const autoSync = await makeKnowledgeBaseConnector(kb.id, organizationId, {
        connectorType: "github",
        syncPermissionsFromSource: true,
      });

      const list = await app.inject({
        method: "GET",
        url: "/api/connectors?limit=50&offset=0",
      });
      expect(list.statusCode).toBe(200);
      expect(list.json().data.map((c: { id: string }) => c.id)).toContain(
        autoSync.id,
      );

      const detail = await app.inject({
        method: "GET",
        url: `/api/connectors/${autoSync.id}`,
      });
      expect(detail.statusCode).toBe(200);
    });

    test("lists connectors for the organization", async () => {
      await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Conn A",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://a.atlassian.net",
          isCloud: true,
          projectKey: "A",
        },
      });
      await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Conn B",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://b.atlassian.net",
          isCloud: true,
          projectKey: "B",
        },
      });

      const response = await app.inject({
        method: "GET",
        url: "/api/connectors?limit=50&offset=0",
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toHaveProperty("data");
      expect(body).toHaveProperty("pagination");
      expect(Array.isArray(body.data)).toBe(true);

      const names = body.data.map((c: { name: string }) => c.name);
      expect(names).toContain("Conn A");
      expect(names).toContain("Conn B");
    });

    test("filters connectors by knowledge base ID", async () => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "Filter KB",
      });
      const assignedConn = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Assigned Conn",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://assigned.atlassian.net",
          isCloud: true,
          projectKey: "ASS",
        },
      });
      await KnowledgeBaseConnectorModel.assignToKnowledgeBase(
        assignedConn.id,
        kb.id,
      );
      await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Unassigned Conn",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://unassigned.atlassian.net",
          isCloud: true,
          projectKey: "UNA",
        },
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors?knowledgeBaseId=${kb.id}&limit=50&offset=0`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      const names = body.data.map((c: { name: string }) => c.name);
      expect(names).toContain("Assigned Conn");
      expect(names).not.toContain("Unassigned Conn");
    });
  });

  describe("PUT /api/connectors/:id", () => {
    test("adds, rotates, and removes web crawler basic auth", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Crawled site",
        connectorType: "web_crawler",
        config: {
          type: "web_crawler",
          startUrl: "http://127.0.0.1:1/",
          allowPrivateNetwork: true,
        },
        secretId: null,
      });
      const update = (payload: Record<string, unknown>) =>
        app.inject({
          method: "PUT",
          url: `/api/connectors/${connector.id}`,
          payload,
        });

      const added = await update({
        credentials: { email: "crawler", apiToken: "first-password" },
      });
      expect(added.statusCode).toBe(200);
      const secretId = added.json().secretId as string;
      expect((await secretManager().getSecret(secretId))?.secret).toEqual({
        email: "crawler",
        apiToken: "first-password",
      });

      // Only the re-entered field changes; the username is kept.
      const rotated = await update({
        credentials: { apiToken: "second-password" },
      });
      expect(rotated.statusCode).toBe(200);
      expect(rotated.json().secretId).toBe(secretId);
      expect((await secretManager().getSecret(secretId))?.secret).toEqual({
        email: "crawler",
        apiToken: "second-password",
      });

      // An unrelated edit keeps the credentials.
      const renamed = await update({ name: "Renamed site" });
      expect(renamed.json().secretId).toBe(secretId);

      const removed = await update({ credentials: null });
      expect(removed.statusCode).toBe(200);
      expect(removed.json().secretId).toBeNull();
      expect(await secretManager().getSecret(secretId)).toBeNull();
    });

    test("only web crawler connectors can remove their credentials", async () => {
      const secret = await secretManager().createSecret(
        { apiToken: "token" },
        "linear-token",
      );
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Linear",
        connectorType: "linear",
        config: { type: "linear", linearApiUrl: "https://api.linear.app" },
        secretId: secret.id,
      });
      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: { credentials: null },
      });
      expect(response.statusCode).toBe(400);
      expect(await secretManager().getSecret(secret.id)).not.toBeNull();
    });

    test("requires an explicit Salesforce OAuth migration and never reuses a stored password", async () => {
      const secret = await secretManager().createSecret(
        { email: "legacy@example.com", apiToken: "old-password" },
        "salesforce-legacy",
      );
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Salesforce legacy",
        connectorType: "salesforce",
        config: {
          type: "salesforce",
          loginUrl: "https://login.salesforce.com",
          objects: ["Account"],
        },
        secretId: secret.id,
      });
      const legacyEdit = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: {
          config: { ...connector.config, authMethod: "soap_legacy" },
          credentials: { apiToken: "rotated-password" },
        },
      });
      expect(legacyEdit.statusCode).toBe(200);
      expect(
        (await secretManager().getSecret(secret.id))?.secret,
      ).toMatchObject({
        email: "legacy@example.com",
        apiToken: "rotated-password",
      });
      const oauthConfig = {
        type: "salesforce",
        authMethod: "oauth_client_credentials",
        loginUrl: "https://example.my.salesforce.com",
        clientId: "consumer-key",
        objects: ["Account"],
      };
      const missingSecret = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: { config: oauthConfig },
      });
      expect(missingSecret.statusCode).toBe(400);
      expect(missingSecret.json().error.message).toContain(
        "new consumer secret",
      );
      expect(
        (await secretManager().getSecret(secret.id))?.secret,
      ).toMatchObject({ apiToken: "rotated-password" });
      expect(
        (await KnowledgeBaseConnectorModel.findById(connector.id))?.config,
      ).toHaveProperty("authMethod", "soap_legacy");

      const migrated = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: {
          config: oauthConfig,
          credentials: { apiToken: "consumer-secret" },
        },
      });
      expect(migrated.statusCode).toBe(200);
      expect(migrated.json().config).toMatchObject(oauthConfig);
      expect(JSON.stringify(migrated.json())).not.toContain("consumer-secret");
      expect(
        (await secretManager().getSecret(secret.id))?.secret,
      ).toMatchObject({ apiToken: "consumer-secret" });

      const edit = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: { name: "Renamed Salesforce", config: oauthConfig },
      });
      expect(edit.statusCode).toBe(200);
      expect(
        (await secretManager().getSecret(secret.id))?.secret,
      ).toMatchObject({ apiToken: "consumer-secret" });

      for (const authMethod of [undefined, "soap_legacy"]) {
        const downgrade = await app.inject({
          method: "PUT",
          url: `/api/connectors/${connector.id}`,
          payload: {
            config: { ...oauthConfig, authMethod },
            credentials: { apiToken: "must-not-be-stored" },
          },
        });
        expect(downgrade.statusCode).toBe(400);
        expect(downgrade.json().error.message).toContain("cannot switch back");
      }
      const invalid = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: {
          config: { ...oauthConfig, loginUrl: "https://login.salesforce.com" },
          credentials: { apiToken: "must-not-be-stored" },
        },
      });
      expect(invalid.statusCode).toBe(400);
      expect(
        (await secretManager().getSecret(secret.id))?.secret,
      ).toMatchObject({ apiToken: "consumer-secret" });
    });

    test("keeps legacy Salesforce connectors readable and disableable before migration", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Legacy Salesforce",
        connectorType: "salesforce",
        config: {
          type: "salesforce",
          loginUrl: "https://login.salesforce.com",
        },
      });
      const read = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}`,
      });
      expect(read.statusCode).toBe(200);
      const disabled = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: { enabled: false },
      });
      expect(disabled.statusCode).toBe(200);
      expect(disabled.json().enabled).toBe(false);
    });

    test("preserves the stored username when rotating only the token", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Rotate Connector",
        connectorType: "perforce",
        config: {
          type: "perforce",
          serverUrl: "https://perforce.example.com:8080",
          depotPaths: ["//depot/docs"],
        },
      });
      const secret = await secretManager().createSecret(
        { email: "svc-knowledge", apiToken: "old-ticket" },
        "connector-rotate",
      );
      await KnowledgeBaseConnectorModel.update(connector.id, {
        secretId: secret.id,
      });

      // The edit dialog omits the email field when left blank.
      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: {
          name: "Rotate Connector",
          credentials: { apiToken: "new-ticket" },
        },
      });

      expect(response.statusCode).toBe(200);
      const updatedSecret = await secretManager().getSecret(secret.id);
      expect(updatedSecret?.secret).toMatchObject({
        email: "svc-knowledge",
        apiToken: "new-ticket",
      });
    });

    test("adds an admin API key without re-entering the API token", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Admin Key Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });
      const secret = await secretManager().createSecret(
        { email: "user@example.com", apiToken: "user-token" },
        "connector-admin-key",
      );
      await KnowledgeBaseConnectorModel.update(connector.id, {
        secretId: secret.id,
      });

      // The edit dialog sends only the fields the admin typed — here just
      // the new admin API key, with the token field left blank.
      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: {
          credentials: { adminApiKey: "org-admin-key" },
        },
      });

      expect(response.statusCode).toBe(200);
      const updatedSecret = await secretManager().getSecret(secret.id);
      expect(updatedSecret?.secret).toMatchObject({
        email: "user@example.com",
        apiToken: "user-token",
        adminApiKey: "org-admin-key",
      });
    });

    test("updates a connector name and schedule", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Original Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });

      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: {
          name: "Updated Connector",
          enabled: false,
          schedule: "0 0 * * *",
        },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.id).toBe(connector.id);
      expect(body.name).toBe("Updated Connector");
      expect(body.enabled).toBe(false);
      expect(body.schedule).toBe("0 0 * * *");
    });

    test("updates the permission-sync interval", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Interval Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });

      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: { permissionSyncIntervalSeconds: 60 * 60 },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().permissionSyncIntervalSeconds).toBe(60 * 60);

      const belowFloor = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: { permissionSyncIntervalSeconds: 60 },
      });
      expect(belowFloor.statusCode).toBe(400);

      // An effectively-infinite interval would silently disable the
      // scheduled pass; follow-documents mode is the way to opt out.
      const aboveCeiling = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: { permissionSyncIntervalSeconds: 30 * 24 * 60 * 60 },
      });
      expect(aboveCeiling.statusCode).toBe(400);
    });

    test("switching a connector to auto-sync-permissions enqueues an immediate deduped permission sync", async () => {
      // Switching into auto-sync (and touching the connector afterwards)
      // uses the ordinary connector update permission (admin role here).
      await MemberModel.updateRole(user.id, organizationId, ADMIN_ROLE_NAME);
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Switch Connector",
        connectorType: "github",
        config: {
          type: "github",
          githubUrl: "https://api.github.com",
          owner: "test-org",
          authMethod: "pat",
        },
        visibility: "org-wide",
      });

      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: { visibility: "auto-sync-permissions" },
      });
      expect(response.statusCode).toBe(200);
      expect(
        await TaskModel.hasPendingOrProcessing("permission_sync", connector.id),
      ).toBe(true);

      // A second no-op-ish update (visibility unchanged) must not enqueue more.
      const again = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: { visibility: "auto-sync-permissions", teamIds: ["team-x"] },
      });
      expect(again.statusCode).toBe(200);
      const { rows } = await db.execute<{ count: number }>(sql`
        SELECT COUNT(*)::int AS count
        FROM tasks
        WHERE task_type = 'permission_sync'
          AND payload->>'connectorId' = ${connector.id}
      `);
      expect(rows[0]?.count).toBe(1);
    });

    test("editing an auto-sync connector stops the pass computed against its old settings", async () => {
      await MemberModel.updateRole(user.id, organizationId, ADMIN_ROLE_NAME);
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Edited Auto-Sync Connector",
        connectorType: "github",
        config: {
          type: "github",
          githubUrl: "https://api.github.com",
          owner: "test-org",
          authMethod: "pat",
        },
        visibility: "auto-sync-permissions",
      });
      const run = await ConnectorRunModel.create({
        connectorId: connector.id,
        runType: "permission",
        status: "running",
        startedAt: new Date(),
        leaseOwner: "worker-1",
        leaseEpoch: 0,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });

      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: {
          config: {
            type: "github",
            githubUrl: "https://api.github.com",
            owner: "moved-org",
            authMethod: "pat",
          },
        },
      });
      expect(response.statusCode).toBe(200);

      // That pass holds the previous settings for its whole duration; left
      // running it would keep reading from the old source and, for a connector
      // that provisions its own runtime, roll that runtime back onto them.
      expect((await ConnectorRunModel.findById(run.id))?.status).toBe(
        "superseded",
      );
      // ...and the replacement pass reconciles the new settings, so the corpus
      // is not left half-reconciled behind a fail-closed ACL.
      expect(
        await TaskModel.hasPendingOrProcessing("permission_sync", connector.id),
      ).toBe(true);
    });

    test("allows connector editors to enable permission sync", async () => {
      await MemberModel.updateRole(user.id, organizationId, "member");
      const connector = await KnowledgeBaseConnectorModel.create(
        {
          organizationId,
          name: "Member Switch Connector",
          connectorType: "github",
          config: {
            type: "github",
            githubUrl: "https://api.github.com",
            owner: "test-org",
            authMethod: "pat",
          },
        },
        accessGrants({ users: [user.id], preset: "edit" }),
      );

      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: { visibility: "auto-sync-permissions" },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().syncPermissionsFromSource).toBe(true);
    });

    test("persists connector updates across reads", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Persist Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });

      await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: { name: "Persisted Name" },
      });

      const getResponse = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}`,
      });

      expect(getResponse.statusCode).toBe(200);
      expect(getResponse.json().name).toBe("Persisted Name");
    });

    test("switching a GitHub App connector to PAT creates an inline secret", async () => {
      const appSecret = await secretManager().createSecret(
        { apiToken: "-----BEGIN PRIVATE KEY-----" },
        "app",
      );
      const appConfig = await GithubAppConfigModel.create({
        organizationId,
        name: "App",
        appId: "1",
        installationId: "1",
        secretId: appSecret.id,
      });
      // App connectors hold no inline secret — credentials live in the config row
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "App Connector",
        connectorType: "github",
        config: {
          type: "github",
          githubUrl: "https://api.github.com",
          owner: "test-org",
          authMethod: "github_app",
          githubAppConfigId: appConfig.id,
        },
        secretId: null,
      });

      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: {
          config: {
            type: "github",
            githubUrl: "https://api.github.com",
            owner: "test-org",
            authMethod: "pat",
          },
          credentials: { apiToken: "ghp_token" },
        },
      });

      expect(response.statusCode).toBe(200);
      const newSecretId = response.json().secretId;
      expect(newSecretId).toBeTruthy();
      const secret = await secretManager().getSecret(newSecretId);
      expect((secret?.secret as { apiToken?: string })?.apiToken).toBe(
        "ghp_token",
      );
    });

    test("rejects inline credentials on a GitHub App connector update", async () => {
      await MemberModel.updateRole(user.id, organizationId, ADMIN_ROLE_NAME);
      const appConfig = await GithubAppConfigModel.create({
        organizationId,
        name: "App",
        appId: "1",
        installationId: "1",
      });
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "App Connector",
        connectorType: "github",
        config: {
          type: "github",
          githubUrl: "https://api.github.com",
          owner: "test-org",
          authMethod: "github_app",
          githubAppConfigId: appConfig.id,
        },
        secretId: null,
      });

      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: { credentials: { apiToken: "ghp_token" } },
      });

      expect(response.statusCode).toBe(400);
    });

    test("switching a GitHub App connector to PAT without credentials is rejected", async () => {
      await MemberModel.updateRole(user.id, organizationId, ADMIN_ROLE_NAME);
      const appConfig = await GithubAppConfigModel.create({
        organizationId,
        name: "App",
        appId: "1",
        installationId: "1",
      });
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "App Connector",
        connectorType: "github",
        config: {
          type: "github",
          githubUrl: "https://api.github.com",
          owner: "test-org",
          authMethod: "github_app",
          githubAppConfigId: appConfig.id,
        },
        secretId: null,
      });

      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: {
          config: {
            type: "github",
            githubUrl: "https://api.github.com",
            owner: "test-org",
            authMethod: "pat",
          },
        },
      });

      expect(response.statusCode).toBe(400);
    });

    test("a rejected App switch does not drop the connector's existing secret", async () => {
      await MemberModel.updateRole(user.id, organizationId, ADMIN_ROLE_NAME);
      const appConfig = await GithubAppConfigModel.create({
        organizationId,
        name: "App",
        appId: "1",
        installationId: "1",
      });
      const secret = await secretManager().createSecret(
        { apiToken: "ghp_existing" },
        "pat-connector",
      );
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "PAT Connector",
        connectorType: "github",
        visibility: "org-wide",
        teamIds: [],
        config: {
          type: "github",
          githubUrl: "https://api.github.com",
          owner: "test-org",
          authMethod: "pat",
        },
        secretId: secret.id,
      });

      // switch to App auth while tripping the team-scoped validation; the
      // request must fail without having deleted the original secret first
      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: {
          visibility: "team-scoped",
          teamIds: [],
          config: {
            type: "github",
            githubUrl: "https://api.github.com",
            owner: "test-org",
            authMethod: "github_app",
            githubAppConfigId: appConfig.id,
          },
        },
      });

      expect(response.statusCode).toBe(400);
      const stored = await KnowledgeBaseConnectorModel.findById(connector.id);
      expect(stored?.secretId).toBe(secret.id);
      expect(await secretManager().getSecret(secret.id)).not.toBeNull();
    });

    test("a GitHub App connector adopts the App config's host", async () => {
      await MemberModel.updateRole(user.id, organizationId, ADMIN_ROLE_NAME);
      const appConfig = await GithubAppConfigModel.create({
        organizationId,
        name: "GHES App",
        githubUrl: "https://ghe.example.com/api/v3",
        appId: "1",
        installationId: "1",
      });

      const response = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "GHES Connector",
          connectorType: "github",
          // the form may leave the default github.com host; the saved connector
          // must inherit the App config's host so the minted token matches
          config: {
            type: "github",
            githubUrl: "https://api.github.com",
            owner: "test-org",
            authMethod: "github_app",
            githubAppConfigId: appConfig.id,
          },
          schedule: "0 */6 * * *",
          enabled: true,
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().config.githubUrl).toBe(
        "https://ghe.example.com/api/v3",
      );
    });

    test("creating a GitHub App connector requires githubAppConfig:read", async ({
      makeCustomRole,
    }) => {
      // A role that may create connectors but holds no credential:read,
      // which a stored GitHub App needs.
      const role = await makeCustomRole(organizationId, {
        permission: { knowledgeSource: ["read", "create"] },
      });
      await MemberModel.updateRole(user.id, organizationId, role.role);
      const appConfig = await GithubAppConfigModel.create({
        organizationId,
        name: "App",
        appId: "1",
        installationId: "1",
      });

      const response = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "App Connector",
          connectorType: "github",
          config: {
            type: "github",
            githubUrl: "https://api.github.com",
            owner: "test-org",
            authMethod: "github_app",
            githubAppConfigId: appConfig.id,
          },
          schedule: "0 */6 * * *",
          enabled: true,
        },
      });

      expect(response.statusCode).toBe(403);
    });

    test("rejects a malformed githubAppConfigId before it reaches the database", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/connectors",
        payload: {
          name: "App Connector",
          connectorType: "github",
          config: {
            type: "github",
            githubUrl: "https://api.github.com",
            owner: "test-org",
            authMethod: "github_app",
            githubAppConfigId: "not-a-uuid",
          },
          schedule: "0 */6 * * *",
          enabled: true,
        },
      });

      expect(response.statusCode).toBe(400);
    });

    test("does not refresh ACLs when visibility inputs are unchanged", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "No ACL Refresh Connector",
        connectorType: "jira",
        visibility: "org-wide",
        teamIds: [],
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });

      const refreshSpy = vi.spyOn(
        knowledgeSourceAccessControlService,
        "refreshConnectorDocumentAccessControlLists",
      );

      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: {
          visibility: "org-wide",
          teamIds: [],
        },
      });

      expect(response.statusCode).toBe(200);
      expect(refreshSpy).not.toHaveBeenCalled();
    });

    test("returns 404 for non-existent connector", async () => {
      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${crypto.randomUUID()}`,
        payload: { name: "Nope" },
      });

      expect(response.statusCode).toBe(404);
    });

    test("rejects team-scoped updates without teamIds", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Invalid Update Connector",
        connectorType: "jira",
        visibility: "org-wide",
        teamIds: [],
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });

      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: {
          visibility: "team-scoped",
          teamIds: [],
        },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toContain(
        "At least one team must be selected for team-scoped connectors",
      );
    });

    test("rejects changing visibility to team-scoped without enterprise license", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Org-Wide Connector",
        connectorType: "jira",
        visibility: "org-wide",
        teamIds: [],
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });

      const original = config.enterpriseFeatures.knowledgeBase;
      Object.defineProperty(config.enterpriseFeatures, "knowledgeBase", {
        value: false,
        writable: true,
        configurable: true,
      });
      enterpriseTier.setUserCountForTesting(9999);
      try {
        const response = await app.inject({
          method: "PUT",
          url: `/api/connectors/${connector.id}`,
          payload: {
            visibility: "team-scoped",
            teamIds: [crypto.randomUUID()],
          },
        });

        expect(response.statusCode).toBe(403);
        expect(response.json().error.message).toContain(
          "Team-scoped connectors require an enterprise license",
        );
      } finally {
        Object.defineProperty(config.enterpriseFeatures, "knowledgeBase", {
          value: original,
          writable: true,
          configurable: true,
        });
        enterpriseTier.setUserCountForTesting(0);
      }
    });

    test("allows updating existing team-scoped connector without enterprise license", async ({
      makeTeam,
      makeTeamMember,
    }) => {
      const team = await makeTeam(organizationId, user.id, {
        name: "Scoped Team",
      });
      await makeTeamMember(team.id, user.id);
      const connector = await KnowledgeBaseConnectorModel.create(
        {
          organizationId,
          name: "Team Connector",
          connectorType: "jira",
          visibility: "team-scoped",
          teamIds: [team.id],
          config: {
            type: "jira",
            jiraBaseUrl: "https://test.atlassian.net",
            isCloud: true,
            projectKey: "TEST",
          },
        },
        // The retired columns say team-scoped; the grant lets the member in.
        accessGrants({ teams: [team.id] }),
      );

      const original = config.enterpriseFeatures.knowledgeBase;
      Object.defineProperty(config.enterpriseFeatures, "knowledgeBase", {
        value: false,
        writable: true,
        configurable: true,
      });
      enterpriseTier.setUserCountForTesting(9999);
      try {
        const response = await app.inject({
          method: "PUT",
          url: `/api/connectors/${connector.id}`,
          payload: {
            name: "Renamed Connector",
          },
        });

        expect(response.statusCode).toBe(200);
        expect(response.json().name).toBe("Renamed Connector");
      } finally {
        Object.defineProperty(config.enterpriseFeatures, "knowledgeBase", {
          value: original,
          writable: true,
          configurable: true,
        });
        enterpriseTier.setUserCountForTesting(0);
      }
    });
  });

  describe("DELETE /api/connectors/:id", () => {
    test("deletes a connector", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "To Delete Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });

      const response = await app.inject({
        method: "DELETE",
        url: `/api/connectors/${connector.id}`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().success).toBe(true);
    });

    test("returns 404 on re-fetch after connector deletion", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Delete Then Fetch Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });

      await app.inject({
        method: "DELETE",
        url: `/api/connectors/${connector.id}`,
      });

      const getResponse = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}`,
      });

      expect(getResponse.statusCode).toBe(404);
    });

    test("returns 404 for non-existent connector", async () => {
      const response = await app.inject({
        method: "DELETE",
        url: `/api/connectors/${crypto.randomUUID()}`,
      });

      expect(response.statusCode).toBe(404);
    });

    test("purges the connector's queued tasks, leaving other connectors' tasks", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Queued Work Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });
      const other = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Survivor Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://survivor.atlassian.net",
          isCloud: true,
          projectKey: "SURV",
        },
      });

      // A content-sync run whose batch_embedding tasks reference it by run id
      // (batch_embedding payloads carry connectorRunId, not connectorId).
      const run = await ConnectorRunModel.create({
        connectorId: connector.id,
        status: "running",
        startedAt: new Date(),
      });
      await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: connector.id },
      });
      await TaskModel.create({
        taskType: "batch_embedding",
        payload: { connectorRunId: run.id, documentIds: ["doc-1"] },
      });
      // The survivor's queued sync must be untouched.
      await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: other.id },
      });

      const response = await app.inject({
        method: "DELETE",
        url: `/api/connectors/${connector.id}`,
      });
      expect(response.statusCode).toBe(200);

      expect(
        await TaskModel.hasPendingOrProcessing("connector_sync", connector.id),
      ).toBe(false);
      expect(
        await TaskModel.hasPendingOrProcessingByType("batch_embedding"),
      ).toBe(false);
      // The survivor's task is still queued.
      expect(
        await TaskModel.hasPendingOrProcessing("connector_sync", other.id),
      ).toBe(true);
    });
  });

  // ===== Connector Knowledge Base Assignments =====

  describe("GET /api/connectors/:id/knowledge-bases", () => {
    test("lists knowledge bases assigned to a connector", async () => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "Assigned KB",
      });
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Assigned Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });
      await KnowledgeBaseConnectorModel.assignToKnowledgeBase(
        connector.id,
        kb.id,
      );

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/knowledge-bases`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].id).toBe(kb.id);
      expect(body.data[0].name).toBe("Assigned KB");
    });

    test("returns empty list when connector has no assignments", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Lonely Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/knowledge-bases`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().data).toEqual([]);
    });
  });

  describe("POST /api/connectors/:id/knowledge-bases", () => {
    test("assigns a connector to knowledge bases", async () => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "Target KB",
      });
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Assignable Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });

      const response = await app.inject({
        method: "POST",
        url: `/api/connectors/${connector.id}/knowledge-bases`,
        payload: { knowledgeBaseIds: [kb.id] },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().success).toBe(true);

      // Verify assignment via GET
      const listResponse = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/knowledge-bases`,
      });
      expect(listResponse.json().data).toHaveLength(1);
      expect(listResponse.json().data[0].id).toBe(kb.id);
    });

    test("rejects assigning a connector to a knowledge base when the caller lacks manage-permissions on the connector", async () => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        createdBy: user.id,
        name: "Target KB",
      });
      const connector = await KnowledgeBaseConnectorModel.create(
        {
          organizationId,
          name: "Read-only Connector",
          connectorType: "jira",
          config: {
            type: "jira",
            jiraBaseUrl: "https://test.atlassian.net",
            isCloud: true,
            projectKey: "TEST",
          },
        },
        accessGrants({ users: [user.id], preset: "use" }),
      );
      await MemberModel.updateRole(user.id, organizationId, "editor");

      const response = await app.inject({
        method: "POST",
        url: `/api/connectors/${connector.id}/knowledge-bases`,
        payload: { knowledgeBaseIds: [kb.id] },
      });

      expect(response.statusCode).toBe(403);
    });
  });

  describe("DELETE /api/connectors/:id/knowledge-bases/:kbId", () => {
    test("unassigns a connector from a knowledge base", async () => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "Unassign KB",
      });
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Unassign Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });
      await KnowledgeBaseConnectorModel.assignToKnowledgeBase(
        connector.id,
        kb.id,
      );

      const response = await app.inject({
        method: "DELETE",
        url: `/api/connectors/${connector.id}/knowledge-bases/${kb.id}`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().success).toBe(true);

      // Verify unassignment
      const listResponse = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/knowledge-bases`,
      });
      expect(listResponse.json().data).toEqual([]);
    });
  });

  // ===== Connector Runs =====

  describe("GET /api/connectors/:id/runs", () => {
    test("lists connector runs (empty initially)", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "Runs Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/runs?limit=10&offset=0`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toHaveProperty("data");
      expect(body).toHaveProperty("pagination");
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.pagination.total).toBe(0);
    });

    test("lists connector runs with data", async ({
      makeKnowledgeBaseConnector,
      makeConnectorRun,
    }) => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "Runs KB",
      });
      const connector = await makeKnowledgeBaseConnector(kb.id, organizationId);
      await makeConnectorRun(connector.id, { status: "success" });
      await makeConnectorRun(connector.id, { status: "failed" });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/runs?limit=10&offset=0`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.data.length).toBe(2);
      expect(body.pagination.total).toBe(2);
    });

    test("flags a queued sync while its task is unclaimed, and clears it once a run is running", async ({
      makeKnowledgeBaseConnector,
      makeConnectorRun,
    }) => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "Queued Runs KB",
      });
      const connector = await makeKnowledgeBaseConnector(kb.id, organizationId);

      // Enqueued but unclaimed: no run row exists yet — the endpoint must
      // surface the gap so the UI can render a synthetic Queued row instead
      // of showing nothing.
      await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: connector.id },
      });
      let response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/runs?limit=10&offset=0`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().queued).toEqual({
        content: true,
        permission: false,
      });

      // Claimed: the task stays pending/processing for the whole run, so a
      // running run row must flip the flag back off.
      await makeConnectorRun(connector.id, { status: "running" });
      response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/runs?limit=10&offset=0`,
      });
      expect(response.json().queued).toEqual({
        content: false,
        permission: false,
      });
    });

    test("filters connector runs by status", async ({
      makeKnowledgeBaseConnector,
      makeConnectorRun,
    }) => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "Runs Status KB",
      });
      const connector = await makeKnowledgeBaseConnector(kb.id, organizationId);
      await makeConnectorRun(connector.id, { status: "success" });
      await makeConnectorRun(connector.id, { status: "failed" });
      await makeConnectorRun(connector.id, { status: "failed" });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/runs?limit=10&offset=0&status=failed`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        data: Array<{ status: string }>;
        pagination: { total: number };
      };
      expect(body.pagination.total).toBe(2);
      expect(body.data.every((run) => run.status === "failed")).toBe(true);
    });

    test("filters connector runs by result across both run families", async ({
      makeKnowledgeBaseConnector,
      makeConnectorRun,
    }) => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "Runs Result KB",
      });
      const connector = await makeKnowledgeBaseConnector(kb.id, organizationId);
      // Documents run that ingested nothing vs one that ingested.
      await makeConnectorRun(connector.id, {
        runType: "content",
        documentsIngested: 0,
      });
      await makeConnectorRun(connector.id, {
        runType: "content",
        documentsIngested: 5,
      });
      // Clean delta pass vs a pass that updated permissions.
      await makeConnectorRun(connector.id, {
        runType: "permission",
        stats: {
          mode: "delta",
          totalDocs: 10,
          docsScanned: 10,
          aclsChanged: 0,
          chunksRewritten: 0,
          failClosed: 0,
          groupsSynced: 2,
          membershipsUpserted: 0,
          contentSyncActiveDuringRun: false,
        },
      });
      await makeConnectorRun(connector.id, {
        runType: "permission",
        stats: {
          mode: "delta",
          totalDocs: 10,
          docsScanned: 10,
          aclsChanged: 3,
          chunksRewritten: 3,
          failClosed: 0,
          groupsSynced: 2,
          membershipsUpserted: 0,
          contentSyncActiveDuringRun: false,
        },
      });

      const withChanges = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/runs?limit=10&offset=0&result=changes`,
      });
      expect(withChanges.statusCode).toBe(200);
      expect(withChanges.json().pagination.total).toBe(2);

      const noChanges = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/runs?limit=10&offset=0&result=no-changes`,
      });
      expect(noChanges.statusCode).toBe(200);
      expect(noChanges.json().pagination.total).toBe(2);
    });

    test("returns 404 for runs of non-existent connector", async () => {
      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${crypto.randomUUID()}/runs?limit=10&offset=0`,
      });

      expect(response.statusCode).toBe(404);
    });
  });

  describe("GET /api/connectors/:id/runs/:runId", () => {
    test("gets a single connector run", async ({
      makeKnowledgeBaseConnector,
      makeConnectorRun,
    }) => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "Single Run KB",
      });
      const connector = await makeKnowledgeBaseConnector(kb.id, organizationId);
      const run = await makeConnectorRun(connector.id, {
        status: "success",
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/runs/${run.id}`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.id).toBe(run.id);
      expect(body.connectorId).toBe(connector.id);
      expect(body.status).toBe("success");
    });

    test("returns 404 for non-existent run", async () => {
      const connector = await KnowledgeBaseConnectorModel.create({
        organizationId,
        name: "No Run Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "TEST",
        },
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/runs/${crypto.randomUUID()}`,
      });

      expect(response.statusCode).toBe(404);
    });
  });

  describe("POST /api/connectors/:id/runs/:runId/cancel", () => {
    test("cancels an active document sync, fences later writes, and clears its queue work", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(kb.id, organizationId);
      const other = await makeKnowledgeBaseConnector(kb.id, organizationId);
      const claim = await ConnectorRunModel.claim({
        connectorId: connector.id,
        owner: "route-test-worker",
        leaseTtlSeconds: 300,
      });
      if (claim.outcome !== "claimed") throw new Error("Run was not claimed");
      await KnowledgeBaseConnectorModel.update(connector.id, {
        lastSyncStatus: "running",
        lastSyncAt: claim.run.startedAt,
      });
      await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: connector.id },
        status: "processing",
        startedAt: new Date(),
      });
      await TaskModel.create({
        taskType: "batch_embedding",
        payload: {
          connectorRunId: claim.run.id,
          documentIds: [crypto.randomUUID()],
        },
      });
      await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: other.id },
      });

      const response = await app.inject({
        method: "POST",
        url: `/api/connectors/${connector.id}/runs/${claim.run.id}/cancel`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ cancelled: true });
      const cancelled = await ConnectorRunModel.findById(claim.run.id);
      expect(cancelled).toMatchObject({
        status: "cancelled",
        error: "Sync cancelled by a user.",
      });
      expect(cancelled?.completedAt).not.toBeNull();
      expect(cancelled?.leaseEpoch).toBe(claim.run.leaseEpoch + 1);
      expect(
        await ConnectorRunModel.updateIfOwned({
          runId: claim.run.id,
          epoch: claim.run.leaseEpoch,
          data: { documentsProcessed: 1 },
        }),
      ).toBeNull();
      expect(
        await TaskModel.deleteActiveForContentRun({
          connectorId: connector.id,
          runId: claim.run.id,
        }),
      ).toBe(0);
      expect(
        await TaskModel.hasPendingOrProcessing("connector_sync", other.id),
      ).toBe(true);
      expect(
        await KnowledgeBaseConnectorModel.findById(connector.id),
      ).toMatchObject({
        lastSyncStatus: "cancelled",
        lastSyncError: null,
      });

      // The audit hook persists after the response; its connector snapshot
      // must expose the state transition so this mutation has a real diff.
      await drainBackgroundWork();
      const { data: auditRows } = await AuditLogModel.findPaginated({
        organizationId,
        resourceType: "connector",
        limit: 20,
        offset: 0,
      });
      const audit = auditRows.find(
        (row) =>
          row.resourceId === connector.id &&
          row.httpMethod === "POST" &&
          row.action === "connector.updated",
      );
      expect(audit?.before?.lastSyncStatus).toBe("running");
      expect(audit?.after?.lastSyncStatus).toBe("cancelled");
    });

    test("rejects a run that is already terminal", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeConnectorRun,
    }) => {
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(kb.id, organizationId);
      const run = await makeConnectorRun(connector.id, { status: "success" });

      const response = await app.inject({
        method: "POST",
        url: `/api/connectors/${connector.id}/runs/${run.id}/cancel`,
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().error.message).toBe(
        "This sync run is no longer in progress",
      );
    });
  });

  // ===== Cross-Entity Behavior =====

  test("deleting a knowledge base removes its connector assignments without deleting the connector", async () => {
    const knowledgeBase = await KnowledgeBaseModel.create({
      organizationId,
      name: "Route Test KB",
    });
    const connector = await KnowledgeBaseConnectorModel.create({
      organizationId,
      name: "Route Test Connector",
      connectorType: "jira",
      config: {
        type: "jira",
        jiraBaseUrl: "https://test.atlassian.net",
        isCloud: true,
        projectKey: "PROJ",
      },
    });
    await KnowledgeBaseConnectorModel.assignToKnowledgeBase(
      connector.id,
      knowledgeBase.id,
    );

    const beforeDeleteResponse = await app.inject({
      method: "GET",
      url: `/api/connectors/${connector.id}/knowledge-bases`,
    });

    expect(beforeDeleteResponse.statusCode).toBe(200);
    expect(beforeDeleteResponse.json()).toEqual({
      data: [
        expect.objectContaining({
          id: knowledgeBase.id,
          name: "Route Test KB",
        }),
      ],
    });

    await KnowledgeBaseModel.delete(knowledgeBase.id);
    expect(await KnowledgeBaseModel.findById(knowledgeBase.id)).toBeNull();

    const connectorResponse = await app.inject({
      method: "GET",
      url: `/api/connectors/${connector.id}`,
    });

    expect(connectorResponse.statusCode).toBe(200);
    expect(connectorResponse.json()).toMatchObject({
      id: connector.id,
      name: "Route Test Connector",
    });

    const connectorKnowledgeBasesResponse = await app.inject({
      method: "GET",
      url: `/api/connectors/${connector.id}/knowledge-bases`,
    });

    expect(connectorKnowledgeBasesResponse.statusCode).toBe(200);
    expect(connectorKnowledgeBasesResponse.json()).toEqual({ data: [] });
  });

  // ===== Health Check =====

  describe("GET /api/knowledge-bases/:id/health", () => {
    test("returns healthy status for existing knowledge base", async () => {
      const kb = await KnowledgeBaseModel.create({
        organizationId,
        name: "Health Check KB",
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/knowledge-bases/${kb.id}/health`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().status).toBe("healthy");
    });

    test("returns 404 for non-existent knowledge base", async () => {
      const response = await app.inject({
        method: "GET",
        url: `/api/knowledge-bases/${crypto.randomUUID()}/health`,
      });

      expect(response.statusCode).toBe(404);
    });
  });

  describe("POST /api/connectors/:id/permission-sync", () => {
    // The admin has ordinary connector update permission and reach.
    beforeEach(async () => {
      await MemberModel.updateRole(user.id, organizationId, ADMIN_ROLE_NAME);
    });

    test("allows a connector editor to trigger a permission sync", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      await MemberModel.updateRole(user.id, organizationId, "editor");
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        {
          connectorType: "github",
          syncPermissionsFromSource: true,
          access: "org",
        },
      );

      const response = await app.inject({
        method: "POST",
        url: `/api/connectors/${connector.id}/permission-sync`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().status).toBe("enqueued");
    });

    test("enqueues a permission_sync task for an auto-sync github connector", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        {
          connectorType: "github",
          syncPermissionsFromSource: true,
        },
      );

      const response = await app.inject({
        method: "POST",
        url: `/api/connectors/${connector.id}/permission-sync`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().status).toBe("enqueued");
      expect(
        await TaskModel.hasPendingOrProcessing("permission_sync", connector.id),
      ).toBe(true);
    });

    test("rejects a non-auto-sync connector with 400", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        {
          connectorType: "github",
        },
      );

      const response = await app.inject({
        method: "POST",
        url: `/api/connectors/${connector.id}/permission-sync`,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toContain(
        "auto-sync-permissions connectors",
      );
    });

    test("rejects a connector type that does not support permission sync", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const kb = await makeKnowledgeBase(organizationId);
      // web_crawler is not a permission-sync connector, but a stored row can
      // still carry the auto-sync visibility; the trigger must reject it.
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        {
          connectorType: "web_crawler",
          syncPermissionsFromSource: true,
        },
      );

      const response = await app.inject({
        method: "POST",
        url: `/api/connectors/${connector.id}/permission-sync`,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toContain("not supported");
    });
  });

  describe("GET /api/connectors/:id/permission-coverage", () => {
    beforeEach(async () => {
      await MemberModel.updateRole(user.id, organizationId, ADMIN_ROLE_NAME);
    });

    test("reports total vs fail-closed documents for an auto-sync connector", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        {
          connectorType: "github",
          syncPermissionsFromSource: true,
        },
      );
      // One directly tagged doc + one still fail-closed (awaiting a pass).
      await KbDocumentModel.create({
        organizationId,
        sourceId: "tagged",
        connectorId: connector.id,
        title: "t",
        content: "c",
        contentHash: "h1",
        acl: ["user_email:alice@example.com"],
      });
      await KbDocumentModel.create({
        organizationId,
        sourceId: "pending",
        connectorId: connector.id,
        title: "t",
        content: "c",
        contentHash: "h2",
        acl: [],
      });
      const emptyContainerKey = "repo:empty";
      const missingContainerKey = "repo:missing";
      const emptyContainerToken = buildContainerToken({
        connectorId: connector.id,
        containerKey: emptyContainerKey,
      });
      await KbContainerAclModel.upsertMany([
        {
          organizationId,
          connectorId: connector.id,
          containerKey: emptyContainerKey,
          acl: [],
        },
      ]);
      // An assignment token is not access by itself: empty and missing
      // container audiences are effectively fail-closed.
      await KbDocumentModel.create({
        organizationId,
        sourceId: "empty-container",
        connectorId: connector.id,
        title: "t",
        content: "c",
        contentHash: "h3",
        acl: [emptyContainerToken],
        containerKey: emptyContainerKey,
      });
      await KbDocumentModel.create({
        organizationId,
        sourceId: "missing-container",
        connectorId: connector.id,
        title: "t",
        content: "c",
        contentHash: "h4",
        acl: [
          buildContainerToken({
            connectorId: connector.id,
            containerKey: missingContainerKey,
          }),
        ],
        containerKey: missingContainerKey,
      });
      // A direct exception remains readable even if its shared audience is
      // empty, so it must not inflate the fail-closed count.
      await KbDocumentModel.create({
        organizationId,
        sourceId: "direct-exception",
        connectorId: connector.id,
        title: "t",
        content: "c",
        contentHash: "h5",
        acl: [emptyContainerToken, "user_email:alice@example.com"],
        containerKey: emptyContainerKey,
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/permission-coverage`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.totalDocuments).toBe(5);
      expect(body.failClosedDocuments).toBe(3);
      expect(body.permissionSyncRunning).toBe(false);
      // Effective global schedule always yields a next run in tests.
      expect(typeof body.nextScheduledAt).toBe("string");
    });

    test("flags a running permission sync", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        {
          connectorType: "github",
          syncPermissionsFromSource: true,
        },
      );
      await ConnectorRunModel.claim({
        connectorId: connector.id,
        owner: "w",
        leaseTtlSeconds: 300,
        runType: "permission",
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/permission-coverage`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().permissionSyncRunning).toBe(true);
    });

    test("flags a queued permission sync before the worker claims a run", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        {
          connectorType: "github",
          syncPermissionsFromSource: true,
        },
      );
      // A manual trigger enqueues a task; the run row appears only when the
      // worker claims it. The gap must still read as "running" in the UI.
      await TaskModel.create({
        taskType: "permission_sync",
        payload: { connectorId: connector.id },
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/permission-coverage`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().permissionSyncRunning).toBe(true);
    });

    test("rejects a non-auto-sync connector with 400", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        { connectorType: "github" },
      );

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/permission-coverage`,
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe("GET /api/connectors/:id/user-groups", () => {
    beforeEach(async () => {
      await MemberModel.updateRole(user.id, organizationId, ADMIN_ROLE_NAME);
    });

    test("aggregates the membership snapshot and resolves members to org users", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeUser,
      makeMember,
    }) => {
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        {
          connectorType: "github",
          syncPermissionsFromSource: true,
        },
      );

      // alice is an org member (resolves); bob has no account (resolves to
      // nobody); dave's email is hidden upstream (recorded, fail-closed).
      const alice = await makeUser({ email: "Alice@Example.com" });
      await makeMember(alice.id, organizationId);
      await KbExternalUserGroupModel.upsertMany([
        {
          organizationId,
          connectorId: connector.id,
          connectorType: "github",
          groupId: "engineers",
          externalAccountId: "alice",
          displayName: "Alice A",
          memberEmail: "alice@example.com",
        },
        {
          organizationId,
          connectorId: connector.id,
          connectorType: "github",
          groupId: "engineers",
          externalAccountId: "bob",
          displayName: "Bob B",
          memberEmail: "bob@example.com",
        },
        {
          organizationId,
          connectorId: connector.id,
          connectorType: "github",
          groupId: "engineers",
          externalAccountId: "dave",
          displayName: "Dave D",
          memberEmail: null,
        },
      ]);
      // Two docs grant the group, one grants only an unknown group.
      await KbDocumentModel.create({
        organizationId,
        sourceId: "d1",
        connectorId: connector.id,
        title: "t",
        content: "c",
        contentHash: "h1",
        acl: ["group:github_engineers"],
      });
      await KbDocumentModel.create({
        organizationId,
        sourceId: "d2",
        connectorId: connector.id,
        title: "t",
        content: "c",
        contentHash: "h2",
        acl: ["group:github_engineers", "user_email:alice@example.com"],
      });
      await KbDocumentModel.create({
        organizationId,
        sourceId: "d3",
        connectorId: connector.id,
        title: "t",
        content: "c",
        contentHash: "h3",
        acl: ["group:github_ghosts"],
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/user-groups`,
      });

      expect(response.statusCode).toBe(200);
      const { groups } = response.json();
      expect(groups).toHaveLength(2);

      const engineers = groups.find(
        (g: { groupId: string }) => g.groupId === "engineers",
      );
      expect(engineers.name).toBeNull();
      expect(engineers.token).toBe("group:github_engineers");
      expect(engineers.documentCount).toBe(2);
      expect(engineers.lastSyncedAt).toEqual(expect.any(String));
      expect(engineers.members).toEqual([
        {
          accountId: "alice",
          displayName: "Alice A",
          email: "alice@example.com",
          accountType: null,
          user: { id: alice.id, name: alice.name, email: alice.email },
          resolvedVia: "email",
        },
        {
          accountId: "bob",
          displayName: "Bob B",
          email: "bob@example.com",
          accountType: null,
          user: null,
          resolvedVia: null,
        },
        // Hidden email: recorded and visible to admins, resolves to nobody.
        {
          accountId: "dave",
          displayName: "Dave D",
          email: null,
          accountType: null,
          user: null,
          resolvedVia: null,
        },
      ]);

      // Granted on a document but absent from the snapshot: visible, no members.
      const ghosts = groups.find(
        (g: { groupId: string }) => g.groupId === "ghosts",
      );
      expect(ghosts).toEqual({
        groupId: "ghosts",
        name: null,
        token: "group:github_ghosts",
        documentCount: 1,
        lastSyncedAt: null,
        members: [],
      });
    });

    test("returns catalog display names and groups with no memberships or documents", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        {
          connectorType: "mfiles",
          syncPermissionsFromSource: true,
        },
      );
      await KbExternalGroupModel.upsertMany([
        {
          organizationId,
          connectorId: connector.id,
          connectorType: "mfiles",
          groupId: "7",
          name: "Engineering Readers",
        },
      ]);

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/user-groups`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().groups).toEqual([
        {
          groupId: "7",
          name: "Engineering Readers",
          token: "group:mfiles_7",
          documentCount: 0,
          lastSyncedAt: expect.any(String),
          members: [],
        },
      ]);
    });

    test("does not resolve a user from another organization's membership", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeUser,
      makeOrganization,
      makeMember,
    }) => {
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        {
          connectorType: "github",
          syncPermissionsFromSource: true,
        },
      );
      // carol exists but is a member of a DIFFERENT org — must not resolve.
      const carol = await makeUser({ email: "carol@example.com" });
      const otherOrg = await makeOrganization();
      await makeMember(carol.id, otherOrg.id);
      await KbExternalUserGroupModel.upsertMany([
        {
          organizationId,
          connectorId: connector.id,
          connectorType: "github",
          groupId: "engineers",
          externalAccountId: "carol@example.com",
          memberEmail: "carol@example.com",
        },
      ]);

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/user-groups`,
      });

      expect(response.statusCode).toBe(200);
      const { groups } = response.json();
      expect(groups[0].members).toEqual([
        {
          accountId: "carol@example.com",
          displayName: null,
          email: "carol@example.com",
          accountType: null,
          user: null,
          resolvedVia: null,
        },
      ]);
    });

    test("rejects a non-auto-sync connector with 400", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        { connectorType: "github" },
      );

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/user-groups`,
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe("PUT/DELETE /api/connectors/:id/member-overrides", () => {
    beforeEach(async () => {
      await MemberModel.updateRole(user.id, organizationId, ADMIN_ROLE_NAME);
    });

    /** Auto-sync connector with one hidden-email membership. */
    async function makeConnectorWithHiddenMember(fixtures: {
      makeKnowledgeBase: (orgId: string) => Promise<{ id: string }>;
      makeKnowledgeBaseConnector: (
        kbId: string,
        orgId: string,
        overrides: Record<string, unknown>,
      ) => Promise<{ id: string }>;
    }) {
      const kb = await fixtures.makeKnowledgeBase(organizationId);
      const connector = await fixtures.makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        { connectorType: "jira", syncPermissionsFromSource: true },
      );
      await KbExternalUserGroupModel.upsertMany([
        {
          organizationId,
          connectorId: connector.id,
          connectorType: "jira",
          groupId: "eng",
          externalAccountId: "acc-hidden",
          displayName: "Hidden H",
          memberEmail: null,
        },
      ]);
      return connector;
    }

    test("maps a hidden-email member to an org user; user-groups reports it as an override", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeUser,
      makeMember,
    }) => {
      const connector = await makeConnectorWithHiddenMember({
        makeKnowledgeBase,
        makeKnowledgeBaseConnector,
      });
      const alice = await makeUser({ email: "alice@example.com" });
      await makeMember(alice.id, organizationId);

      const putResponse = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}/member-overrides`,
        payload: { externalAccountId: "acc-hidden", userId: alice.id },
      });
      expect(putResponse.statusCode).toBe(200);

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/user-groups`,
      });
      expect(response.json().groups[0].members).toEqual([
        {
          accountId: "acc-hidden",
          displayName: "Hidden H",
          email: null,
          accountType: null,
          user: { id: alice.id, name: alice.name, email: alice.email },
          resolvedVia: "override",
        },
      ]);
    });

    test("automatic email matching takes precedence over an override", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeUser,
      makeMember,
    }) => {
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        { connectorType: "jira", syncPermissionsFromSource: true },
      );
      const alice = await makeUser({ email: "alice@example.com" });
      await makeMember(alice.id, organizationId);
      const bob = await makeUser({ email: "bob@example.com" });
      await makeMember(bob.id, organizationId);
      // Membership matches alice by email; an admin override pointing at bob
      // is inert while the automatic match holds (by definition of
      // auto-sync permissions — the source's identity wins).
      await KbExternalUserGroupModel.upsertMany([
        {
          organizationId,
          connectorId: connector.id,
          connectorType: "jira",
          groupId: "eng",
          externalAccountId: "acc-1",
          memberEmail: "alice@example.com",
        },
      ]);
      await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}/member-overrides`,
        payload: { externalAccountId: "acc-1", userId: bob.id },
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/user-groups`,
      });
      expect(response.json().groups[0].members[0]).toMatchObject({
        user: { id: alice.id, name: alice.name, email: alice.email },
        resolvedVia: "email",
      });
    });

    test("rejects mapping to a user outside the organization with 404", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeUser,
    }) => {
      const connector = await makeConnectorWithHiddenMember({
        makeKnowledgeBase,
        makeKnowledgeBaseConnector,
      });
      // Exists as a user, but is not a member of this org.
      const outsider = await makeUser({ email: "outsider@example.com" });

      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}/member-overrides`,
        payload: { externalAccountId: "acc-hidden", userId: outsider.id },
      });
      expect(response.statusCode).toBe(404);
    });

    test("rejects a non-auto-sync connector with 400", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeUser,
      makeMember,
    }) => {
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        { connectorType: "jira" },
      );
      const alice = await makeUser({ email: "alice@example.com" });
      await makeMember(alice.id, organizationId);

      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}/member-overrides`,
        payload: { externalAccountId: "acc-1", userId: alice.id },
      });
      expect(response.statusCode).toBe(400);
    });

    test("deleting a mapping falls back to email resolution (nobody for a hidden email)", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeUser,
      makeMember,
    }) => {
      const connector = await makeConnectorWithHiddenMember({
        makeKnowledgeBase,
        makeKnowledgeBaseConnector,
      });
      const alice = await makeUser({ email: "alice@example.com" });
      await makeMember(alice.id, organizationId);
      await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}/member-overrides`,
        payload: { externalAccountId: "acc-hidden", userId: alice.id },
      });

      const deleteResponse = await app.inject({
        method: "DELETE",
        url: `/api/connectors/${connector.id}/member-overrides/acc-hidden`,
      });
      expect(deleteResponse.statusCode).toBe(200);

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${connector.id}/user-groups`,
      });
      expect(response.json().groups[0].members[0]).toMatchObject({
        user: null,
        resolvedVia: null,
      });

      // Deleting again: nothing to remove.
      const repeat = await app.inject({
        method: "DELETE",
        url: `/api/connectors/${connector.id}/member-overrides/acc-hidden`,
      });
      expect(repeat.statusCode).toBe(404);
    });

    test("saving and removing a mapping each enqueue a forced audience-refresh pass", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeUser,
      makeMember,
    }) => {
      const connector = await makeConnectorWithHiddenMember({
        makeKnowledgeBase,
        makeKnowledgeBaseConnector,
      });
      const alice = await makeUser({ email: "alice@example.com" });
      await makeMember(alice.id, organizationId);

      const refreshTasks = async () =>
        (
          await db.execute<{ payload: Record<string, unknown> }>(sql`
            SELECT payload FROM tasks
            WHERE task_type = 'permission_sync'
              AND payload->>'connectorId' = ${connector.id}
              AND payload->>'refreshAudiences' = 'true'
          `)
        ).rows;

      const putResponse = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}/member-overrides`,
        payload: { externalAccountId: "acc-hidden", userId: alice.id },
      });
      expect(putResponse.statusCode).toBe(200);
      // A DIRECT grant to the mapped account only materializes when container
      // audiences are re-resolved — the save must schedule that itself.
      expect(await refreshTasks()).toHaveLength(1);

      const deleteResponse = await app.inject({
        method: "DELETE",
        url: `/api/connectors/${connector.id}/member-overrides/acc-hidden`,
      });
      expect(deleteResponse.statusCode).toBe(200);
      expect(await refreshTasks()).toHaveLength(2);
    });

    test("mapping writes a connector.updated audit row whose snapshot diffs the override", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeUser,
      makeMember,
    }) => {
      const connector = await makeConnectorWithHiddenMember({
        makeKnowledgeBase,
        makeKnowledgeBaseConnector,
      });
      const alice = await makeUser({ email: "alice@example.com" });
      await makeMember(alice.id, organizationId);

      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}/member-overrides`,
        payload: { externalAccountId: "acc-hidden", userId: alice.id },
      });
      expect(response.statusCode).toBe(200);
      // The audit row is written fire-and-forget after the response.
      await drainBackgroundWork();

      const { data } = await AuditLogModel.findPaginated({
        organizationId,
        resourceType: "connector",
        limit: 20,
        offset: 0,
      });
      const row = data.find(
        (r) => r.resourceId === connector.id && r.httpMethod === "PUT",
      );
      expect(row?.action).toBe("connector.updated");
      expect(row?.outcome).toBe("success");
      expect(row?.before?.memberOverrides).toEqual([]);
      expect(row?.after?.memberOverrides).toEqual([
        `acc-hidden -> alice@example.com (${alice.id})`,
      ]);
    });

    test("unmapping writes connector.updated (not connector.deleted) with the override removed", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeUser,
      makeMember,
    }) => {
      const connector = await makeConnectorWithHiddenMember({
        makeKnowledgeBase,
        makeKnowledgeBaseConnector,
      });
      const alice = await makeUser({ email: "alice@example.com" });
      await makeMember(alice.id, organizationId);
      await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}/member-overrides`,
        payload: { externalAccountId: "acc-hidden", userId: alice.id },
      });

      const deleteResponse = await app.inject({
        method: "DELETE",
        url: `/api/connectors/${connector.id}/member-overrides/acc-hidden`,
      });
      expect(deleteResponse.statusCode).toBe(200);
      await drainBackgroundWork();

      const { data } = await AuditLogModel.findPaginated({
        organizationId,
        resourceType: "connector",
        limit: 20,
        offset: 0,
      });
      const row = data.find(
        (r) => r.resourceId === connector.id && r.httpMethod === "DELETE",
      );
      // The mapping DELETE must read as a connector update (the connector
      // survives), with the removed mapping visible in the diff.
      expect(row?.action).toBe("connector.updated");
      expect(row?.outcome).toBe("success");
      expect(row?.before?.memberOverrides).toEqual([
        `acc-hidden -> alice@example.com (${alice.id})`,
      ]);
      expect(row?.after?.memberOverrides).toEqual([]);
    });
  });
});

// ===== RBAC Permission Configuration =====
// Verify that the permission map correctly restricts member access to read-only.
// This is the declarative layer that the auth middleware enforces at runtime.

describe("knowledge base permission configuration", () => {
  test("member permissions only allow read and query for knowledgeSource", async () => {
    const { memberPermissions } =
      await import("@archestra/shared/access-control");
    expect(memberPermissions.knowledgeSource).toEqual(["read", "query"]);
  });

  test("admin permissions include full CRUD for knowledgeSource", async () => {
    const { adminPermissions } =
      await import("@archestra/shared/access-control");
    expect(adminPermissions.knowledgeSource).toContain("read");
    expect(adminPermissions.knowledgeSource).toContain("create");
    expect(adminPermissions.knowledgeSource).toContain("update");
    expect(adminPermissions.knowledgeSource).toContain("delete");
    expect(adminPermissions.knowledgeSource).toContain("query");
  });

  test("knowledge base routes require correct permissions", async () => {
    const { requiredEndpointPermissionsMap } =
      await import("@archestra/shared/access-control");
    const { RouteId } = await import("@archestra/shared");

    // Read routes require knowledgeSource:read
    expect(requiredEndpointPermissionsMap[RouteId.GetKnowledgeBases]).toEqual({
      knowledgeSource: ["read"],
    });
    expect(requiredEndpointPermissionsMap[RouteId.GetKnowledgeBase]).toEqual({
      knowledgeSource: ["read"],
    });
    expect(
      requiredEndpointPermissionsMap[RouteId.GetKnowledgeBaseHealth],
    ).toEqual({ knowledgeSource: ["read"] });

    // Create route requires knowledgeSource:create
    expect(requiredEndpointPermissionsMap[RouteId.CreateKnowledgeBase]).toEqual(
      { knowledgeSource: ["create"] },
    );

    // Update route requires knowledgeSource:update
    expect(requiredEndpointPermissionsMap[RouteId.UpdateKnowledgeBase]).toEqual(
      { knowledgeSource: ["update"] },
    );

    // Delete route requires knowledgeSource:delete
    expect(requiredEndpointPermissionsMap[RouteId.DeleteKnowledgeBase]).toEqual(
      { knowledgeSource: ["delete"] },
    );

    // Connector read routes require knowledgeSource:read
    expect(requiredEndpointPermissionsMap[RouteId.GetConnectors]).toEqual({
      knowledgeSource: ["read"],
    });
    expect(requiredEndpointPermissionsMap[RouteId.GetConnector]).toEqual({
      knowledgeSource: ["read"],
    });
    expect(requiredEndpointPermissionsMap[RouteId.GetConnectorRuns]).toEqual({
      knowledgeSource: ["read"],
    });
    expect(requiredEndpointPermissionsMap[RouteId.GetConnectorRun]).toEqual({
      knowledgeSource: ["read"],
    });

    // Connector write routes require knowledgeSource:create/update/delete
    expect(requiredEndpointPermissionsMap[RouteId.CreateConnector]).toEqual({
      knowledgeSource: ["create"],
    });
    expect(requiredEndpointPermissionsMap[RouteId.UpdateConnector]).toEqual({
      knowledgeSource: ["update"],
    });
    expect(requiredEndpointPermissionsMap[RouteId.DeleteConnector]).toEqual({
      knowledgeSource: ["delete"],
    });
  });

  describe("knowledge source visibility", () => {
    let app: FastifyInstanceWithZod;
    let user: User;
    let organizationId: string;

    beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
      user = await makeUser();
      const organization = await makeOrganization();
      organizationId = organization.id;
      await makeMember(user.id, organizationId, { role: "member" });

      app = createFastifyInstance();
      app.addHook("onRequest", async (request) => {
        (request as typeof request & { user: unknown }).user = user;
        (
          request as typeof request & {
            organizationId: string;
          }
        ).organizationId = organizationId;
      });

      const { default: knowledgeBaseRoutes } = await import("./knowledge-base");
      await app.register(knowledgeBaseRoutes);
    });

    afterEach(async () => {
      await app.close();
    });

    test("GET /api/knowledge-bases returns all knowledge bases and filters nested connectors by visibility", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeTeam,
      makeUser,
    }) => {
      const hiddenOwner = await makeUser();
      const hiddenTeam = await makeTeam(organizationId, hiddenOwner.id, {
        name: "Hidden Team",
      });

      const orgWideKb = await makeKnowledgeBase(organizationId, {
        name: "Org Wide KB",
        access: "org",
      });
      const visibleTeamKb = await makeKnowledgeBase(organizationId, {
        name: "Visible Team KB",
        access: "org",
      });
      const hiddenTeamKb = await makeKnowledgeBase(organizationId, {
        name: "Hidden Team KB",
        access: "org",
      });
      const kbWithHiddenConnector = await makeKnowledgeBase(organizationId, {
        name: "KB With Hidden Connector",
        access: "org",
      });

      const visibleConnector = await makeKnowledgeBaseConnector(
        orgWideKb.id,
        organizationId,
        {
          name: "Visible Connector",
          connectorType: "jira",
          access: "org",
        },
      );
      await makeKnowledgeBaseConnector(visibleTeamKb.id, organizationId, {
        name: "Visible Team Connector",
        connectorType: "confluence",
        access: "org",
      });
      await makeKnowledgeBaseConnector(hiddenTeamKb.id, organizationId, {
        name: "Hidden Team Connector",
        connectorType: "github",
        access: { teams: [hiddenTeam.id] },
      });
      await makeKnowledgeBaseConnector(
        kbWithHiddenConnector.id,
        organizationId,
        {
          name: "Hidden Connector On Visible KB",
          connectorType: "gitlab",
          access: { teams: [hiddenTeam.id] },
        },
      );

      const response = await app.inject({
        method: "GET",
        url: "/api/knowledge-bases?limit=20&offset=0",
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        data: Array<{
          name: string;
          connectors: Array<{
            id: string;
            name: string;
            connectorType: string;
          }>;
        }>;
        pagination: { total: number };
      };

      expect(body.pagination.total).toBe(4);
      expect(body.data.map((kb) => kb.name).sort()).toEqual([
        "Hidden Team KB",
        "KB With Hidden Connector",
        "Org Wide KB",
        "Visible Team KB",
      ]);
      expect(
        body.data.find((kb) => kb.name === "Org Wide KB")?.connectors,
      ).toEqual([
        {
          id: visibleConnector.id,
          name: "Visible Connector",
          connectorType: "jira",
        },
      ]);
      expect(
        body.data.find((kb) => kb.name === "KB With Hidden Connector")
          ?.connectors,
      ).toEqual([]);
    });

    test("GET /api/connectors filters hidden connectors from results", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeTeam,
      makeUser,
    }) => {
      const hiddenOwner = await makeUser();
      const hiddenTeam = await makeTeam(organizationId, hiddenOwner.id);
      const kb = await makeKnowledgeBase(organizationId, { name: "Search KB" });

      const visibleConnector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        {
          name: "Visible Connector",
          access: "org",
        },
      );
      await makeKnowledgeBaseConnector(kb.id, organizationId, {
        name: "Hidden Connector",
        access: { teams: [hiddenTeam.id] },
      });

      const response = await app.inject({
        method: "GET",
        url: "/api/connectors?limit=20&offset=0",
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        data: Array<{ id: string; name: string }>;
        pagination: { total: number };
      };

      expect(body.pagination.total).toBe(1);
      expect(body.data).toEqual([
        expect.objectContaining({
          id: visibleConnector.id,
          name: "Visible Connector",
        }),
      ]);
    });

    test("GET /api/connectors/:id returns 404 for hidden team-scoped connector", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeTeam,
      makeUser,
    }) => {
      const hiddenOwner = await makeUser();
      const hiddenTeam = await makeTeam(organizationId, hiddenOwner.id);
      const kb = await makeKnowledgeBase(organizationId);
      const hiddenConnector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        { access: { teams: [hiddenTeam.id] } },
      );

      const response = await app.inject({
        method: "GET",
        url: `/api/connectors/${hiddenConnector.id}`,
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({
        error: {
          message: "Connector not found",
          type: "api_not_found_error",
        },
      });
    });

    test("PUT /api/connectors/:id rejects a caller with read-only connector access", async () => {
      const connector = await KnowledgeBaseConnectorModel.create(
        {
          organizationId,
          name: "Read-only auto-sync connector",
          connectorType: "github",
          config: {
            type: "github",
            githubUrl: "https://api.github.com",
            owner: "test-org",
            authMethod: "pat",
          },
          visibility: "auto-sync-permissions",
        },
        accessGrants({ users: [user.id], preset: "view" }),
      );

      const response = await app.inject({
        method: "PUT",
        url: `/api/connectors/${connector.id}`,
        payload: { visibility: "org-wide" },
      });

      expect(response.statusCode).toBe(404);
      expect(
        await KnowledgeBaseConnectorModel.findById(connector.id),
      ).toMatchObject({
        visibility: "auto-sync-permissions",
        syncPermissionsFromSource: true,
      });
    });

    test("DELETE /api/connectors/:id rejects read-only connector access", async () => {
      const connector = await KnowledgeBaseConnectorModel.create(
        {
          organizationId,
          name: "Read-only connector",
          connectorType: "jira",
          config: {
            type: "jira",
            jiraBaseUrl: "https://jira.example.com",
            isCloud: true,
            projectKey: "TEST",
          },
        },
        accessGrants({ users: [user.id], preset: "view" }),
      );

      const response = await app.inject({
        method: "DELETE",
        url: `/api/connectors/${connector.id}`,
      });

      expect(response.statusCode).toBe(404);
      expect(
        await KnowledgeBaseConnectorModel.findById(connector.id),
      ).not.toBeNull();
    });

    test("connector visibility inherits from a parent team without crossing sibling branches", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeTeam,
      makeTeamMember,
    }) => {
      const parent = await makeTeam(organizationId, user.id);
      const child = await makeTeam(organizationId, user.id, {
        parentId: parent.id,
      });
      const sibling = await makeTeam(organizationId, user.id);
      await makeTeamMember(child.id, user.id);
      const kb = await makeKnowledgeBase(organizationId);
      const inherited = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        {
          name: "Inherited Connector",
          access: { teams: [parent.id] },
        },
      );
      const hidden = await makeKnowledgeBaseConnector(kb.id, organizationId, {
        name: "Sibling Connector",
        access: { teams: [sibling.id] },
      });

      const listResponse = await app.inject({
        method: "GET",
        url: "/api/connectors?limit=20&offset=0",
      });
      const listedIds = listResponse
        .json()
        .data.map((connector: { id: string }) => connector.id);
      expect(listResponse.statusCode).toBe(200);
      expect(listedIds).toContain(inherited.id);
      expect(listedIds).not.toContain(hidden.id);

      const inheritedResponse = await app.inject({
        method: "GET",
        url: `/api/connectors/${inherited.id}`,
      });
      const hiddenResponse = await app.inject({
        method: "GET",
        url: `/api/connectors/${hidden.id}`,
      });
      expect(inheritedResponse.statusCode).toBe(200);
      expect(hiddenResponse.statusCode).toBe(404);
    });

    test("PUT /api/connectors/:id refreshes document and chunk ACL when visibility changes", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeTeam,
    }) => {
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        {
          access: { users: [user.id], preset: "edit" },
        },
      );
      const team = await makeTeam(organizationId, user.id, {
        name: "Scoped Team",
      });
      const document = await KbDocumentModel.create({
        organizationId,
        sourceId: "ext-1",
        connectorId: connector.id,
        title: "Doc 1",
        content: "content",
        contentHash: "hash-1",
        acl: ["org:*"],
      });
      await KbChunkModel.insertMany([
        {
          documentId: document.id,
          content: "chunk 1",
          chunkIndex: 0,
          acl: ["org:*"],
        },
      ]);

      const original = config.enterpriseFeatures.knowledgeBase;
      Object.defineProperty(config.enterpriseFeatures, "knowledgeBase", {
        value: true,
        writable: true,
        configurable: true,
      });

      let response: Awaited<ReturnType<typeof app.inject>>;
      try {
        response = await app.inject({
          method: "PUT",
          url: `/api/connectors/${connector.id}`,
          payload: {
            visibility: "team-scoped",
            teamIds: [team.id],
          },
        });
      } finally {
        Object.defineProperty(config.enterpriseFeatures, "knowledgeBase", {
          value: original,
          writable: true,
          configurable: true,
        });
        enterpriseTier.setUserCountForTesting(0);
      }

      expect(response.statusCode).toBe(200);
      const refreshedDocument = await KbDocumentModel.findById(document.id);
      const refreshedChunks = await KbChunkModel.findByDocument(document.id);
      expect(refreshedDocument?.acl).toEqual([`team:${team.id}`]);
      expect(refreshedChunks[0]?.acl).toEqual([`team:${team.id}`]);
    });
  });
});
