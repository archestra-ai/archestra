import { ADMIN_ROLE_NAME } from "@archestra/shared";
import { vi } from "vitest";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { AgentModel, OrganizationModel } from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";

/**
 * `organizations.default_agent_id` names the agent new chats start on for
 * members without a default of their own. Agents soft-delete, so the column's
 * foreign key never clears it: deleting the agent has to. Left set, Settings →
 * Agents stores a dead id behind an empty picker.
 */
describe("DELETE /api/agents — the organization's default agent", () => {
  let app: FastifyInstanceWithZod;
  let admin: User;
  let organizationId: string;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    organizationId = (await makeOrganization()).id;
    admin = await makeUser();
    await makeMember(admin.id, organizationId, { role: ADMIN_ROLE_NAME });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      Object.assign(request, { user: admin, organizationId });
    });
    const { default: agentRoutes } = await import("./agent");
    await app.register(agentRoutes);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  const defaultAgentId = async () =>
    (await OrganizationModel.getById(organizationId))?.defaultAgentId ?? null;

  test("deleting the default agent clears the setting", async ({
    makeInternalAgent,
  }) => {
    const agent = await makeInternalAgent({ organizationId });
    await OrganizationModel.patch(organizationId, { defaultAgentId: agent.id });

    const response = await app.inject({
      method: "DELETE",
      url: `/api/agents/${agent.id}`,
    });

    expect(response.statusCode).toBe(200);
    expect(await AgentModel.findById(agent.id)).toBeNull();
    expect(await defaultAgentId()).toBeNull();
  });

  test("a bulk delete that includes the default agent clears the setting", async ({
    makeInternalAgent,
  }) => {
    const agent = await makeInternalAgent({ organizationId });
    const other = await makeInternalAgent({ organizationId });
    await OrganizationModel.patch(organizationId, { defaultAgentId: agent.id });

    const response = await app.inject({
      method: "DELETE",
      url: "/api/agents/bulk",
      payload: { ids: [agent.id, other.id] },
    });

    expect(response.statusCode).toBe(200);
    expect(await defaultAgentId()).toBeNull();
  });

  test("deleting another agent leaves the setting alone", async ({
    makeInternalAgent,
  }) => {
    const agent = await makeInternalAgent({ organizationId });
    const other = await makeInternalAgent({ organizationId });
    await OrganizationModel.patch(organizationId, { defaultAgentId: agent.id });

    await app.inject({ method: "DELETE", url: `/api/agents/${other.id}` });

    expect(await defaultAgentId()).toBe(agent.id);
  });

  test("restoring the agent does not make it the default again", async ({
    makeInternalAgent,
  }) => {
    const agent = await makeInternalAgent({ organizationId });
    await OrganizationModel.patch(organizationId, { defaultAgentId: agent.id });
    await app.inject({ method: "DELETE", url: `/api/agents/${agent.id}` });

    const response = await app.inject({
      method: "POST",
      url: `/api/agents/${agent.id}/restore`,
    });

    expect(response.statusCode).toBe(200);
    expect(await defaultAgentId()).toBeNull();
  });
});
