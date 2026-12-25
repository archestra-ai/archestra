import { buildCustomAgentRuntime } from "@archestra/shared";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { AgentModel } from "@/models";
import { assertCanEmailOrganizationCredentials } from "@/services/agent-runtime/agent-config-validation";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import {
  authenticatedRouteApp,
  USER_HEADER,
} from "@/test/authenticated-route-app";
import type { AgentRuntime, User } from "@/types";
import agentRoutes from "./agent";

const runtimeReading = (
  scope: "shared" | "per_user",
  credentialId = "deploy-token",
): AgentRuntime => ({
  ...buildCustomAgentRuntime({ image: "example.test/worker:v1" }),
  credentials: [
    {
      key: "DEPLOY_TOKEN",
      credentialId,
      scope,
      label: "Deploy token",
      required: true,
    },
  ],
});
const PUBLIC_EMAIL = {
  incomingEmailEnabled: true,
  incomingEmailSecurityMode: "public",
} as const;

describe("opening an Agent that holds an organization credential to email", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let admin: User;
  let editor: User;

  beforeEach(async ({ makeOrganization, makeAdmin, makeUser, makeMember }) => {
    organizationId = (await makeOrganization()).id;
    admin = await makeAdmin();
    await makeMember(admin.id, organizationId, { role: "admin" });
    // A member who may edit the Agents below, and nothing more.
    editor = await makeUser();
    await makeMember(editor.id, organizationId);
    app = await authenticatedRouteApp({
      organizationId,
      routes: [agentRoutes],
    });
  });

  afterEach(async () => {
    await app.close();
  });

  const update = (as: User, agentId: string, payload: object) =>
    app.inject({
      method: "PUT",
      url: `/api/agents/${agentId}`,
      headers: { [USER_HEADER]: as.id },
      payload,
    });

  test("takes what running it takes outside private mode, and nothing more for edits that open nothing", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      authorId: admin.id,
      access: { users: [editor.id], preset: "edit" },
      runtime: runtimeReading("shared"),
    });

    const refused = await update(editor, agent.id, PUBLIC_EMAIL);
    expect(refused.statusCode, refused.body).toBe(403);
    expect((await AgentModel.findById(agent.id))?.incomingEmailEnabled).toBe(
      false,
    );
    // Private mode runs as the sender, so the run itself authorizes them.
    const asSender = await update(editor, agent.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "private",
    });
    expect(asSender.statusCode, asSender.body).toBe(200);

    const opened = await update(admin, agent.id, PUBLIC_EMAIL);
    expect(opened.statusCode, opened.body).toBe(200);
    const renamed = await update(editor, agent.id, { name: "Renamed" });
    expect(renamed.statusCode, renamed.body).toBe(200);
  });

  test("admitting more senders to an Agent already open takes the same, narrowing them does not", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      authorId: admin.id,
      access: { users: [editor.id], preset: "edit" },
      runtime: runtimeReading("shared"),
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "internal",
      incomingEmailAllowedDomain: "example.com",
    });

    const toAnyone = await update(editor, agent.id, PUBLIC_EMAIL);
    expect(toAnyone.statusCode, toAnyone.body).toBe(403);
    const toAnotherDomain = await update(editor, agent.id, {
      incomingEmailAllowedDomain: "elsewhere.test",
    });
    expect(toAnotherDomain.statusCode, toAnotherDomain.body).toBe(403);
    expect(await AgentModel.findById(agent.id)).toMatchObject({
      incomingEmailSecurityMode: "internal",
      incomingEmailAllowedDomain: "example.com",
    });

    expect((await update(admin, agent.id, PUBLIC_EMAIL)).statusCode).toBe(200);
    const narrowed = await update(editor, agent.id, {
      incomingEmailSecurityMode: "internal",
      incomingEmailAllowedDomain: "example.com",
    });
    expect(narrowed.statusCode, narrowed.body).toBe(200);
  });

  test("an Agent whose credentials are each user's own opens to email for its editor", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      authorId: admin.id,
      access: { users: [editor.id], preset: "edit" },
      runtime: runtimeReading("per_user"),
    });

    const opened = await update(editor, agent.id, PUBLIC_EMAIL);
    expect(opened.statusCode, opened.body).toBe(200);
  });

  test("restoring a version that had email open is refused the same way", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      authorId: admin.id,
      access: { users: [editor.id], preset: "edit" },
      runtime: runtimeReading("shared"),
      ...PUBLIC_EMAIL,
    });
    await AgentModel.update(agent.id, { incomingEmailEnabled: false });
    const restore = (as: User) =>
      app.inject({
        method: "POST",
        url: `/api/agents/${agent.id}/versions/1/restore`,
        headers: { [USER_HEADER]: as.id },
      });

    const refused = await restore(editor);
    expect(refused.statusCode, refused.body).toBe(403);
    expect((await AgentModel.findById(agent.id))?.incomingEmailEnabled).toBe(
      false,
    );
    const restored = await restore(admin);
    expect(restored.statusCode, restored.body).toBe(200);
  });

  test("an Agent already open to email takes a new organization credential only from someone who could open it", async () => {
    const opened = {
      ...PUBLIC_EMAIL,
      incomingEmailAllowedDomain: null,
      runtime: runtimeReading("shared"),
    };
    const attach = (as: User, credentialId: string) =>
      assertCanEmailOrganizationCredentials({
        organizationId,
        userId: as.id,
        previous: opened,
        change: { runtime: runtimeReading("shared", credentialId) },
      });

    await expect(attach(editor, "another-token")).rejects.toMatchObject({
      statusCode: 403,
    });
    await expect(attach(editor, "deploy-token")).resolves.toBeUndefined();
    await expect(attach(admin, "another-token")).resolves.toBeUndefined();
  });
});
