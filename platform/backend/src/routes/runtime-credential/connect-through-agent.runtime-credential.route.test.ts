// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AgentModel from "@/models/agent";
import { createRuntimeCredentialDefinition } from "@/services/agent-runtime/runtime-credentials";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { TestAccess } from "@/test/access-grants";
import { registerRoutePermissions } from "@/test/route-permissions";
import type { User } from "@/types";
import routes from "./runtime-credential.routes";

/**
 * Connecting your own value through an agent.
 *
 * Sharing an agent lets its users run it, so it also lets them connect the
 * personal values it asks each person for. Without this, every credential the
 * agent binds needed its own grant, kept in step with the agent's sharing by
 * hand.
 */
describe("connecting a personal value through an agent", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let admin: User;
  let runner: User;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    organizationId = (await makeOrganization()).id;
    admin = await makeUser();
    await makeMember(admin.id, organizationId, { role: "admin" });
    runner = await makeUser();
    await makeMember(runner.id, organizationId, { role: "member" });
    await createRuntimeCredentialDefinition({
      organizationId,
      userId: admin.id,
      definition: {
        key: "npm-token",
        name: "npm token",
        kind: "secret",
        description: "",
        icon: null,
        allowPersonal: true,
        allowOrganization: false,
      },
      // Shared with no one: only the agent can reach it for the runner.
      initialGrants: [],
    });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      Object.assign(request, { user: runner, organizationId });
    });
    registerRoutePermissions(app);
    registerAuditLogHook(app);
    await app.register(routes);
  });

  afterEach(async () => {
    await app.close();
  });

  const agentBinding = (params: {
    makeAgent: (overrides: Record<string, unknown>) => Promise<{ id: string }>;
    scope: "per_user" | "shared";
    access: TestAccess;
  }) =>
    params.makeAgent({
      organizationId,
      authorId: admin.id,
      agentType: "agent",
      access: params.access,
      runtime: {
        image: "runtime:test",
        command: null,
        inferenceProtocol: "openai_chat",
        backend: "kubernetes",
        steerMode: "tmux_keys",
        privileged: false,
        environment: null,
        credentials: [
          {
            key: "NPM_TOKEN",
            credentialId: "npm-token",
            scope: params.scope,
            label: "npm token",
            required: true,
          },
        ],
        ttlHours: 1,
        idleTimeoutMinutes: 5,
      },
    });

  const connect = () =>
    app.inject({
      method: "PUT",
      url: "/api/credentials/npm-token/personal",
      payload: { value: "npm-test-value" },
    });

  test("is refused when no agent the runner may use asks for it", async () => {
    expect((await connect()).statusCode).toBe(404);
  });

  test("is allowed once an agent shared with the runner asks each person for it", async ({
    makeAgent,
  }) => {
    await agentBinding({
      makeAgent,
      scope: "per_user",
      access: { users: [runner.id], preset: "use" },
    });

    const connected = await connect();
    expect(connected.statusCode, connected.body).toBe(200);
    // The value is the runner's own.
    const removed = await app.inject({
      method: "DELETE",
      url: "/api/credentials/npm-token/personal",
    });
    expect(removed.json()).toEqual({ deleted: true });
  });

  test("reaches no further than the runner's own value", async ({
    makeAgent,
  }) => {
    await agentBinding({
      makeAgent,
      scope: "per_user",
      access: { users: [runner.id], preset: "use" },
    });

    // The organization's value, had it one, still takes `update` on the
    // credential.
    const organization = await app.inject({
      method: "PUT",
      url: "/api/credentials/npm-token/organization",
      payload: { value: "npm-org-value" },
    });
    expect(organization.statusCode).toBe(404);
    // And the credential stays unlisted for them.
    expect((await app.inject({ url: "/api/credentials" })).json()).toEqual([]);
  });

  test("needs an agent the runner may use, not one they may only view", async ({
    makeAgent,
  }) => {
    await agentBinding({
      makeAgent,
      scope: "per_user",
      access: { users: [runner.id], preset: "view" },
    });
    expect((await connect()).statusCode).toBe(404);
  });

  test("an agent that holds one shared value does not ask the runner for theirs", async ({
    makeAgent,
  }) => {
    await agentBinding({
      makeAgent,
      scope: "shared",
      access: { users: [runner.id], preset: "use" },
    });
    expect((await connect()).statusCode).toBe(404);
  });

  test("a deleted agent asks for nothing", async ({ makeAgent }) => {
    const agent = await agentBinding({
      makeAgent,
      scope: "per_user",
      access: { users: [runner.id], preset: "use" },
    });
    await AgentModel.delete(agent.id);
    expect((await connect()).statusCode).toBe(404);
  });
});
