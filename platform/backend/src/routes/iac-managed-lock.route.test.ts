import { BUILT_IN_AGENT_IDS } from "@archestra/shared";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import { auth as betterAuth } from "@/auth/better-auth";
import { authPlugin } from "@/auth/fastify-plugin";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import {
  AgentModel,
  ChatOpsConfigModel,
  CredentialDefinitionLabelModel,
  ScheduleTriggerLabelModel,
  SlackAgentBotLabelModel,
} from "@/models";
import ServiceAccountModel from "@/models/service-account";
import { createRuntimeCredentialDefinition } from "@/services/agent-runtime/runtime-credentials";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import a2aRemoteAgentRoutes from "./a2a-remote-agent/a2a-remote-agent.routes";
import agentRoutes from "./agent";
import agentToolRoutes from "./agent-tool";
import organizationRoutes from "./organization";
import resourcePermissionRoutes from "./resource-permission/resource-permission.routes";
import runtimeCredentialRoutes from "./runtime-credential/runtime-credential.routes";
import scheduleTriggerRoutes from "./schedule-trigger";

vi.mock("@/observability");

const LOCK = { key: "managed-by", value: "terraform" };

describe("IaC-managed label lock", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let adminUserId: string;
  /** A service account's token: the identity infrastructure as code uses. */
  let serviceAccount: { authorization: string };

  // A request with no Authorization header signs in as the admin's browser
  // session; one with the token signs in as the service account.
  const asSession = (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    payload?: unknown,
  ) =>
    app.inject({
      method,
      url,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  const asServiceAccount = (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    payload?: unknown,
  ) =>
    app.inject({
      method,
      url,
      headers: serviceAccount,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });

  const setLock = (label: typeof LOCK | null) =>
    asServiceAccount("PATCH", "/api/organization/auth-settings", {
      iacManagedLabel: label,
    });

  const createManagedAgent = async (name = "Polished agent") => {
    const response = await asServiceAccount("POST", "/api/agents", {
      name,
      agentType: "agent",
      labels: [LOCK, { key: "team", value: "platform" }],
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json() as { id: string; name: string };
  };

  const expectLocked = (response: { statusCode: number; body: string }) => {
    expect(response.statusCode, response.body).toBe(409);
    expect(JSON.parse(response.body).error).toMatchObject({
      internal_code: "iac_managed_locked",
    });
  };

  beforeEach(
    async ({ makeAdmin, makeMember, makeOrganization, makeSession }) => {
      const organization = await makeOrganization();
      organizationId = organization.id;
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

      const account = await ServiceAccountModel.create({
        organizationId,
        name: "Terraform",
        role: "admin",
        createdBy: null,
      });
      const token = await ServiceAccountModel.createToken({
        serviceAccountId: account.id,
        organizationId,
        name: "Apply",
      });
      serviceAccount = { authorization: token.token };

      app = createFastifyInstance();
      await app.register(authPlugin);
      await app.register(organizationRoutes);
      await app.register(agentRoutes);
      await app.register(agentToolRoutes);
      await app.register(a2aRemoteAgentRoutes);
      await app.register(resourcePermissionRoutes);
      await app.register(runtimeCredentialRoutes);
      await app.register(scheduleTriggerRoutes);
    },
  );

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  test("an administrator or a service account sets the label; other settings editors cannot", async ({
    makeCustomRole,
    makeUser,
    makeMember,
    makeSession,
  }) => {
    const bySession = await asSession(
      "PATCH",
      "/api/organization/auth-settings",
      { iacManagedLabel: LOCK },
    );
    expect(bySession.statusCode, bySession.body).toBe(200);
    expect(bySession.json().iacManagedLabel).toEqual(LOCK);

    const cleared = await setLock(null);
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json().iacManagedLabel).toBeNull();

    // Clearing the label unlocks everything, so holding the settings
    // permission through a custom role is not enough.
    const settingsEditor = await makeCustomRole(organizationId, {
      permission: { organizationSettings: ["read", "update"] },
    });
    const editor = await makeUser();
    await makeMember(editor.id, organizationId, { role: settingsEditor.role });
    const session = await makeSession(editor.id, {
      activeOrganizationId: organizationId,
    });
    vi.spyOn(betterAuth.api, "getSession").mockResolvedValue({
      response: { user: editor, session },
      headers: new Headers(),
    } as never);
    const otherSetting = await asSession(
      "PATCH",
      "/api/organization/security-settings",
      { keepMediaInLogs: true },
    );
    expect(otherSetting.statusCode, otherSetting.body).toBe(200);
    const byEditor = await asSession(
      "PATCH",
      "/api/organization/auth-settings",
      { iacManagedLabel: LOCK },
    );
    expect(byEditor.statusCode, byEditor.body).toBe(403);
  });

  test("a managed agent refuses the browser and accepts the service account", async () => {
    expect((await setLock(LOCK)).statusCode).toBe(200);
    const agent = await createManagedAgent();
    const url = `/api/agents/${agent.id}`;

    expectLocked(await asSession("PUT", url, { name: "Hand edited" }));
    expectLocked(
      await asSession("PUT", url, {
        subagentLoadBalancing: { enabled: false, algorithm: "random" },
      }),
    );
    // Unlocking by dropping the label is a change like any other.
    expectLocked(await asSession("PUT", url, { labels: [] }));
    expectLocked(await asSession("DELETE", url));
    expect((await AgentModel.findById(agent.id))?.name).toBe("Polished agent");

    const byCode = await asServiceAccount("PUT", url, { name: "From code" });
    expect(byCode.statusCode, byCode.body).toBe(200);
    expect(byCode.json().name).toBe("From code");
  });

  test("what a managed agent owns is locked with it", async () => {
    expect((await setLock(LOCK)).statusCode).toBe(200);
    const agent = await createManagedAgent();

    expectLocked(
      await asSession("PUT", `/api/agents/${agent.id}/tool-exclusions`, {
        excludedToolIds: [],
      }),
    );
    expectLocked(
      await asSession("PUT", `/api/agents/${agent.id}/subagent-exclusions`, {
        excludedSubagentIds: [],
      }),
    );
    expectLocked(
      await asSession("POST", `/api/agents/${agent.id}/a2a-delegations`, {
        connectionIds: [],
      }),
    );

    const policyUrl = `/api/resource-permissions/agent/${agent.id}`;
    const policy = await asSession("GET", policyUrl);
    expect(policy.statusCode, policy.body).toBe(200);
    expectLocked(
      await asSession("PUT", policyUrl, {
        revision: policy.json().revision,
        grants: [
          {
            subject: { type: "user", id: adminUserId },
            actions: ["read", "use", "update", "delete", "manage-permissions"],
          },
        ],
      }),
    );
  });

  test("the browser can neither label an agent as managed nor create one", async ({
    makeAgent,
  }) => {
    expect((await setLock(LOCK)).statusCode).toBe(200);
    const plain = await makeAgent({ organizationId, agentType: "agent" });

    expectLocked(
      await asSession("PUT", `/api/agents/${plain.id}`, { labels: [LOCK] }),
    );
    expect(await AgentModel.findById(plain.id)).toMatchObject({ labels: [] });

    expectLocked(
      await asSession("POST", "/api/agents", {
        name: "Sneaky",
        agentType: "agent",
        labels: [LOCK],
      }),
    );
    expect(
      await db
        .select({ id: schema.agentsTable.id })
        .from(schema.agentsTable)
        .where(eq(schema.agentsTable.name, "Sneaky")),
    ).toEqual([]);

    // An agent without the label stays editable.
    const edited = await asSession("PUT", `/api/agents/${plain.id}`, {
      name: "Renamed",
    });
    expect(edited.statusCode, edited.body).toBe(200);
  });

  test("a copy of a managed agent is the browser user's own, without the label", async () => {
    expect((await setLock(LOCK)).statusCode).toBe(200);
    const agent = await createManagedAgent();

    const copy = await asSession("POST", `/api/agents/${agent.id}/clone`, {});
    expect(copy.statusCode, copy.body).toBe(200);
    expect(copy.json().labels).toEqual([
      expect.objectContaining({ key: "team", value: "platform" }),
    ]);
    const edited = await asSession("PUT", `/api/agents/${copy.json().id}`, {
      name: "My experiment",
    });
    expect(edited.statusCode, edited.body).toBe(200);
    // The source keeps its label.
    expect(
      (await AgentModel.findById(agent.id))?.labels.map((label) => label.key),
    ).toContain(LOCK.key);
  });

  test("the trash is not locked: a person restores a deleted managed agent, which is locked again", async () => {
    expect((await setLock(LOCK)).statusCode).toBe(200);
    const agent = await createManagedAgent();
    const destroy = () => asServiceAccount("DELETE", `/api/agents/${agent.id}`);
    expect((await destroy()).statusCode).toBe(200);

    const restored = await asSession("POST", `/api/agents/${agent.id}/restore`);
    expect(restored.statusCode, restored.body).toBe(200);
    expectLocked(
      await asSession("PUT", `/api/agents/${agent.id}`, {
        name: "Hand edited",
      }),
    );

    expect((await destroy()).statusCode).toBe(200);
    const purged = await asSession(
      "DELETE",
      `/api/agents/${agent.id}/permanent`,
    );
    expect(purged.statusCode, purged.body).toBe(200);
  });

  test("deleting an agent is refused while a schedule or Slack bot managed as code goes with it, the trash included", async ({
    makeScheduleTrigger,
  }) => {
    expect((await setLock(LOCK)).statusCode).toBe(200);
    const created = await asSession("POST", "/api/agents", {
      name: "Hand made",
      agentType: "agent",
    });
    expect(created.statusCode, created.body).toBe(200);
    const agentId: string = created.json().id;
    const schedule = await makeScheduleTrigger({
      organizationId,
      agentId,
      actorUserId: adminUserId,
    });
    await ScheduleTriggerLabelModel.syncLabels(schedule.id, [LOCK]);
    await ChatOpsConfigModel.saveSlackAgentBot({
      agentId,
      enabled: false,
      botToken: "",
      signingSecret: "s",
      appId: "A_CODE",
    });
    await SlackAgentBotLabelModel.syncLabels(agentId, [LOCK]);

    const refusedFor = async (child: RegExp) => {
      const response = await asSession("DELETE", `/api/agents/${agentId}`);
      expectLocked(response);
      expect(response.json().error.message).toMatch(child);
    };
    await refusedFor(/schedule managed as code/);
    await ScheduleTriggerLabelModel.syncLabels(schedule.id, []);
    await refusedFor(/Slack bot is managed as code/);

    // The code deletes the agent; a person's permanent delete would still
    // take the managed bot with it.
    expect(
      (await asServiceAccount("DELETE", `/api/agents/${agentId}`)).statusCode,
    ).toBe(200);
    expectLocked(await asSession("DELETE", `/api/agents/${agentId}/permanent`));
    await SlackAgentBotLabelModel.syncLabels(agentId, []);
    const purged = await asSession(
      "DELETE",
      `/api/agents/${agentId}/permanent`,
    );
    expect(purged.statusCode, purged.body).toBe(200);
  });

  test("the code creates, changes and deletes a managed credential and schedule", async ({
    makeScheduleTrigger,
  }) => {
    expect((await setLock(LOCK)).statusCode).toBe(200);
    const created = await asServiceAccount("POST", "/api/credentials", {
      key: "deploy-token",
      kind: "secret",
      name: "Deploy token",
      allowPersonal: false,
      allowOrganization: true,
      labels: [LOCK],
    });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json().labels).toEqual([expect.objectContaining(LOCK)]);
    const renamed = await asServiceAccount(
      "PATCH",
      "/api/credentials/deploy-token",
      { name: "Renamed" },
    );
    expect(renamed.statusCode, renamed.body).toBe(200);
    const removed = await asServiceAccount(
      "DELETE",
      "/api/credentials/deploy-token",
    );
    expect(removed.statusCode, removed.body).toBe(200);

    const agent = await createManagedAgent();
    const schedule = await makeScheduleTrigger({
      organizationId,
      agentId: agent.id,
      actorUserId: adminUserId,
    });
    const labelled = await asServiceAccount(
      "PUT",
      `/api/schedule-triggers/${schedule.id}`,
      { name: "Nightly", labels: [LOCK] },
    );
    expect(labelled.statusCode, labelled.body).toBe(200);
    expect(labelled.json().labels).toEqual([expect.objectContaining(LOCK)]);
    const paused = await asServiceAccount(
      "POST",
      `/api/schedule-triggers/${schedule.id}/disable`,
    );
    expect(paused.statusCode, paused.body).toBe(200);
    const deleted = await asServiceAccount(
      "DELETE",
      `/api/schedule-triggers/${schedule.id}`,
    );
    expect(deleted.statusCode, deleted.body).toBe(200);
  });

  test("a Slack label left behind without its bot locks nothing", async () => {
    expect((await setLock(LOCK)).statusCode).toBe(200);
    const created = await asSession("POST", "/api/agents", {
      name: "Bot removed halfway",
      agentType: "agent",
    });
    expect(created.statusCode, created.body).toBe(200);
    const agentId: string = created.json().id;
    await SlackAgentBotLabelModel.syncLabels(agentId, [LOCK]);
    const deleted = await asSession("DELETE", `/api/agents/${agentId}`);
    expect(deleted.statusCode, deleted.body).toBe(200);
  });

  test("who can reach a managed credential is locked with it", async () => {
    expect((await setLock(LOCK)).statusCode).toBe(200);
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
    const policyUrl = `/api/resource-permissions/credential/${credential.id}`;
    const policy = await asSession("GET", policyUrl);
    expect(policy.statusCode, policy.body).toBe(200);
    expectLocked(
      await asSession("PUT", policyUrl, {
        revision: policy.json().revision,
        grants: [],
      }),
    );
  });

  test("a built-in agent takes the label, which locks its prompt, model and key", async ({
    makeAgent,
  }) => {
    expect((await setLock(LOCK)).statusCode).toBe(200);
    const builtIn = await makeAgent({
      organizationId,
      builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.CONTEXT_COMPACTION },
    });
    const url = `/api/agents/${builtIn.id}`;

    const labelled = await asServiceAccount("PUT", url, { labels: [LOCK] });
    expect(labelled.statusCode, labelled.body).toBe(200);
    expectLocked(await asSession("PUT", url, { systemPrompt: "By hand" }));
    const byCode = await asServiceAccount("PUT", url, {
      systemPrompt: "From code",
    });
    expect(byCode.statusCode, byCode.body).toBe(200);
  });

  test("clearing the setting unlocks every labelled agent", async () => {
    expect((await setLock(LOCK)).statusCode).toBe(200);
    const agent = await createManagedAgent();
    expectLocked(
      await asSession("PUT", `/api/agents/${agent.id}`, { name: "Nope" }),
    );

    expect((await setLock(null)).statusCode).toBe(200);
    const edited = await asSession("PUT", `/api/agents/${agent.id}`, {
      name: "Hand edited",
    });
    expect(edited.statusCode, edited.body).toBe(200);
  });
});
