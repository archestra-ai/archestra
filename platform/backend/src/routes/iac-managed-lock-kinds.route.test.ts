import { vi } from "vitest";
import { auth as betterAuth } from "@/auth/better-auth";
import { authPlugin } from "@/auth/fastify-plugin";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import {
  AppEntityLabelModel,
  CredentialDefinitionLabelModel,
  EnvironmentLabelModel,
  LimitLabelModel,
  McpCatalogEntityLabelModel,
  ScheduleTriggerLabelModel,
  ServiceAccountLabelModel,
  SkillLabelModel,
  TeamEntityLabelModel,
  VirtualApiKeyLabelModel,
} from "@/models/entity-labels";
import EnvironmentModel from "@/models/environment";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import LimitModel from "@/models/limit";
import OrganizationModel from "@/models/organization";
import { createRuntimeCredentialDefinition } from "@/services/agent-runtime/runtime-credentials";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import appRoutes from "./app/app.routes";
import environmentRoutes from "./environment";
import limitsRoutes from "./limits";
import projectRoutes from "./project/project.routes";
import runtimeCredentialRoutes from "./runtime-credential/runtime-credential.routes";
import scheduleTriggerRoutes from "./schedule-trigger";
import serviceAccountRoutes from "./service-account";
import skillShareRoutes from "./skill-share/skill-share.routes";
import skillRoutes from "./skill/skill.routes";
import teamRoutes from "./team";
import virtualApiKeysRoutes from "./virtual-api-key/virtual-api-key.routes";

vi.mock("@/observability");

const LOCK = { key: "managed-by", value: "terraform" };

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * The lock across object kinds, beyond agents (iac-managed-lock.route.test.ts).
 * Every request runs twice against the same object: refused while it carries
 * the label, accepted once the label is gone, so the refusal is the lock's.
 */
describe("IaC-managed label lock across kinds", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let adminUserId: string;

  const asSession = (method: Method, url: string, payload?: object) =>
    app.inject({ method, url, ...(payload ? { payload } : {}) });

  const expectLocked = (response: { statusCode: number; body: string }) => {
    expect(response.statusCode, response.body).toBe(409);
    expect(JSON.parse(response.body).error).toMatchObject({
      internal_code: "iac_managed_locked",
    });
  };

  /** Refused with the label, then accepted on the same object without it. */
  const expectLockedThenAllowed = async (params: {
    labels: { syncLabels: (id: string, labels: (typeof LOCK)[]) => unknown };
    id: string;
    request: () => ReturnType<typeof asSession>;
  }) => {
    // Internal work has no caller, so the label goes on as it would from code.
    await params.labels.syncLabels(params.id, [LOCK]);
    expectLocked(await params.request());
    await params.labels.syncLabels(params.id, []);
    const allowed = await params.request();
    expect(allowed.statusCode, allowed.body).toBeLessThan(300);
  };

  beforeEach(
    async ({ makeAdmin, makeMember, makeOrganization, makeSession }) => {
      const organization = await makeOrganization();
      organizationId = organization.id;
      await OrganizationModel.patch(organizationId, { iacManagedLabel: LOCK });
      const admin = await makeAdmin();
      adminUserId = admin.id;
      await makeMember(admin.id, organizationId, { role: "admin" });
      const session = await makeSession(admin.id, {
        activeOrganizationId: organizationId,
      });
      vi.spyOn(betterAuth.api, "getSession").mockResolvedValue({
        response: { user: admin, session },
        headers: new Headers(),
      } as never);

      app = createFastifyInstance();
      await app.register(authPlugin);
      for (const routes of [
        appRoutes,
        environmentRoutes,
        limitsRoutes,
        projectRoutes,
        runtimeCredentialRoutes,
        scheduleTriggerRoutes,
        serviceAccountRoutes,
        skillRoutes,
        skillShareRoutes,
        teamRoutes,
        virtualApiKeysRoutes,
      ]) {
        await app.register(routes);
      }
    },
  );

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  test("a skill: its delete, one at a time and in bulk", async ({
    makeSkill,
  }) => {
    const skill = await makeSkill(organizationId, { authorId: adminUserId });
    await SkillLabelModel.syncLabels(skill.id, [LOCK]);
    const bulk = await asSession("POST", "/api/skills/bulk-delete", {
      skillIds: [skill.id],
    });
    expect(bulk.statusCode, bulk.body).toBe(200);
    expect(bulk.json().failed).toEqual([
      expect.objectContaining({
        id: skill.id,
        error: expect.stringContaining("managed as code"),
      }),
    ]);

    await expectLockedThenAllowed({
      labels: SkillLabelModel,
      id: skill.id,
      request: () => asSession("DELETE", `/api/skills/${skill.id}`),
    });
  });

  test("a skill: a person cannot publish it on a link, but can rotate one it is on", async ({
    makeSkill,
  }) => {
    const skill = await makeSkill(organizationId, { authorId: adminUserId });
    const created = await asSession("POST", "/api/skill-share-links", {
      skillIds: [skill.id],
    });
    expect(created.statusCode, created.body).toBe(200);

    // Rotating a leaked token stays open once the skill is managed.
    await SkillLabelModel.syncLabels(skill.id, [LOCK]);
    const rotated = await asSession(
      "POST",
      `/api/skill-share-links/${created.json().link.id}/rotate`,
      { skillIds: [skill.id] },
    );
    expect(rotated.statusCode, rotated.body).toBe(200);

    await SkillLabelModel.syncLabels(skill.id, []);
    await expectLockedThenAllowed({
      labels: SkillLabelModel,
      id: skill.id,
      request: () =>
        asSession("POST", "/api/skill-share-links", { skillIds: [skill.id] }),
    });
  });

  test("a team: its settings and its members", async ({
    makeTeam,
    makeUser,
    makeMember,
  }) => {
    const team = await makeTeam(organizationId, adminUserId);
    const member = await makeUser();
    await makeMember(member.id, organizationId, { role: "member" });

    await expectLockedThenAllowed({
      labels: TeamEntityLabelModel,
      id: team.id,
      request: () =>
        asSession("POST", `/api/teams/${team.id}/members`, {
          userId: member.id,
          role: "member",
        }),
    });
    await expectLockedThenAllowed({
      labels: TeamEntityLabelModel,
      id: team.id,
      request: () =>
        asSession("PUT", `/api/teams/${team.id}`, { name: "Renamed" }),
    });
  });

  test("a service account: its settings and its keys", async ({
    makeServiceAccount,
  }) => {
    const account = await makeServiceAccount(organizationId);

    await expectLockedThenAllowed({
      labels: ServiceAccountLabelModel,
      id: account.id,
      request: () =>
        asSession("POST", `/api/service-accounts/${account.id}/tokens`, {
          name: "By hand",
        }),
    });
    await expectLockedThenAllowed({
      labels: ServiceAccountLabelModel,
      id: account.id,
      request: () =>
        asSession("PATCH", `/api/service-accounts/${account.id}`, {
          name: "Renamed",
        }),
    });
  });

  test("a virtual key", async ({ makeVirtualApiKey }) => {
    const virtualKey = await makeVirtualApiKey(organizationId);

    await expectLockedThenAllowed({
      labels: VirtualApiKeyLabelModel,
      id: virtualKey.id,
      request: () =>
        asSession("DELETE", `/api/llm-virtual-keys/${virtualKey.id}`),
    });
  });

  test("a limit: its value is locked, resetting its usage is not", async () => {
    const limit = await LimitModel.create({
      entityType: "organization",
      entityId: organizationId,
      limitType: "token_cost",
      limitValue: 100,
    });
    await LimitLabelModel.syncLabels(limit.id, [LOCK]);
    const reset = await asSession("POST", `/api/limits/${limit.id}/reset`);
    expect(reset.statusCode, reset.body).toBe(200);

    await expectLockedThenAllowed({
      labels: LimitLabelModel,
      id: limit.id,
      request: () =>
        asSession("PATCH", `/api/limits/${limit.id}`, { limitValue: 50 }),
    });
  });

  test("an environment", async () => {
    const environment = await EnvironmentModel.create({
      organizationId,
      name: "staging",
    });

    await expectLockedThenAllowed({
      labels: EnvironmentLabelModel,
      id: environment.id,
      request: () =>
        asSession("PATCH", `/api/environments/${environment.id}`, {
          description: "Hand edited",
        }),
    });
  });

  test("deleting an environment moves a managed MCP server out with the rest", async ({
    makeInternalMcpCatalog,
  }) => {
    const doomed = await EnvironmentModel.create({
      organizationId,
      name: "doomed",
    });
    const target = await EnvironmentModel.create({
      organizationId,
      name: "target",
    });
    const server = await makeInternalMcpCatalog({
      organizationId,
      environmentId: doomed.id,
      serverType: "remote",
      serverUrl: "https://mcp.example.com/mcp",
    });
    await McpCatalogEntityLabelModel.syncLabels(server.id, [LOCK]);

    const deleted = await asSession(
      "DELETE",
      `/api/environments/${doomed.id}?targetEnvironmentId=${target.id}`,
    );
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(
      (await InternalMcpCatalogModel.findById(server.id))?.environmentId,
    ).toBe(target.id);
  });

  test("an app: its settings are locked, pinning it is not", async ({
    makeApp,
  }) => {
    const created = await makeApp({ organizationId, authorId: adminUserId });
    await AppEntityLabelModel.syncLabels(created.id, [LOCK]);
    const pinned = await asSession("PUT", `/api/apps/${created.id}/pin`);
    expect(pinned.statusCode, pinned.body).toBe(200);

    await expectLockedThenAllowed({
      labels: AppEntityLabelModel,
      id: created.id,
      request: () =>
        asSession("PATCH", `/api/apps/${created.id}`, { name: "Renamed" }),
    });
  });

  test("a credential: its settings and delete are locked, depositing its value is not", async () => {
    const credential = await createRuntimeCredentialDefinition({
      organizationId,
      userId: adminUserId,
      definition: {
        key: "deploy-token",
        name: "Deploy token",
        description: "",
        icon: null,
        allowPersonal: false,
        allowOrganization: true,
      },
    });
    await CredentialDefinitionLabelModel.syncLabels(credential.id, [LOCK]);
    const deposited = await asSession(
      "PUT",
      "/api/credentials/deploy-token/organization",
      { value: "rotated-secret" },
    );
    expect(deposited.statusCode, deposited.body).toBe(200);
    const listed = await asSession("GET", "/api/credentials");
    expect(
      listed.json().find(({ key }: { key: string }) => key === "deploy-token")
        ?.labels,
    ).toEqual([expect.objectContaining(LOCK)]);

    await expectLockedThenAllowed({
      labels: CredentialDefinitionLabelModel,
      id: credential.id,
      request: () =>
        asSession("PATCH", "/api/credentials/deploy-token", {
          name: "Renamed",
        }),
    });
    await expectLockedThenAllowed({
      labels: CredentialDefinitionLabelModel,
      id: credential.id,
      request: () => asSession("DELETE", "/api/credentials/deploy-token"),
    });
  });

  test("a schedule: its edit, pause and delete are locked, running it is not", async ({
    makeAgent,
    makeScheduleTrigger,
  }) => {
    const agent = await makeAgent({ organizationId, agentType: "agent" });
    const trigger = await makeScheduleTrigger({
      organizationId,
      agentId: agent.id,
      actorUserId: adminUserId,
    });
    await ScheduleTriggerLabelModel.syncLabels(trigger.id, [LOCK]);
    const read = await asSession("GET", `/api/schedule-triggers/${trigger.id}`);
    expect(read.json().labels).toEqual([expect.objectContaining(LOCK)]);
    const ran = await asSession(
      "POST",
      `/api/schedule-triggers/${trigger.id}/run-now`,
    );
    expect(ran.statusCode, ran.body).toBe(200);

    for (const request of [
      () =>
        asSession("PUT", `/api/schedule-triggers/${trigger.id}`, {
          name: "Renamed",
        }),
      () => asSession("POST", `/api/schedule-triggers/${trigger.id}/disable`),
      () => asSession("POST", `/api/schedule-triggers/${trigger.id}/enable`),
      () => asSession("DELETE", `/api/schedule-triggers/${trigger.id}`),
    ]) {
      await expectLockedThenAllowed({
        labels: ScheduleTriggerLabelModel,
        id: trigger.id,
        request,
      });
    }
  });

  test("deleting a project is refused while it holds a managed schedule, the trash included", async ({
    makeAgent,
    makeScheduleTrigger,
  }) => {
    const agent = await makeAgent({ organizationId, agentType: "agent" });
    const created = await asSession("POST", "/api/projects", {
      name: "Reports",
    });
    expect(created.statusCode, created.body).toBe(200);
    const projectId: string = created.json().id;
    const trigger = await makeScheduleTrigger({
      organizationId,
      agentId: agent.id,
      actorUserId: adminUserId,
      projectId,
    });
    await ScheduleTriggerLabelModel.syncLabels(trigger.id, [LOCK]);

    const refused = await asSession("DELETE", `/api/projects/${projectId}`);
    expectLocked(refused);
    expect(refused.json().error.message).toMatch(/schedule managed as code/);

    // Deleted another way (the code's own delete), its purge is refused too.
    await ScheduleTriggerLabelModel.syncLabels(trigger.id, []);
    const deleted = await asSession("DELETE", `/api/projects/${projectId}`);
    expect(deleted.statusCode, deleted.body).toBe(200);
    await ScheduleTriggerLabelModel.syncLabels(trigger.id, [LOCK]);
    expectLocked(
      await asSession("DELETE", `/api/projects/${projectId}/permanent`),
    );
  });

  test("a person cannot put the label on an object", async ({ makeTeam }) => {
    const team = await makeTeam(organizationId, adminUserId);
    expectLocked(
      await asSession("PUT", `/api/teams/${team.id}`, { labels: [LOCK] }),
    );
    expectLocked(
      await asSession("POST", "/api/environments", {
        name: "sneaky",
        labels: [LOCK],
      }),
    );
    expectLocked(
      await asSession("POST", "/api/credentials", {
        key: "sneaky",
        name: "Sneaky",
        allowPersonal: false,
        allowOrganization: true,
        labels: [LOCK],
      }),
    );
  });
});
