import { ADMIN_ROLE_NAME, MEMBER_ROLE_NAME } from "@archestra/shared";
import config from "@/config";
import db, { schema } from "@/database";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { McpToolCallModel } from "@/models";
import { openappaBatteriesService } from "@/openappa/batteries";
import { guardrailsPolicyService } from "@/services/guardrails-policy";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { createRestrictedEnvironment } from "@/test/environments";
import type { User } from "@/types";
import routes from "./openappa-label-changes.routes";

describe("GET /api/openappa/label-changes", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let caller: User;
  beforeEach(async ({ makeOrganization }) => {
    organizationId = (await makeOrganization()).id;
    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      Object.assign(request, { user: caller, organizationId });
    });
    await app.register(routes);
  });
  afterEach(async () => {
    await app.close();
  });

  const list = (llmSessionId: string) =>
    app.inject({
      method: "GET",
      url: `/api/openappa/label-changes?llmSessionId=${llmSessionId}`,
    });

  test("returns a session's label history oldest first, naming the tool a result came from", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    caller = await makeUser();
    await makeMember(caller.id, organizationId, { role: ADMIN_ROLE_NAME });
    const agent = await makeAgent({ organizationId });
    await McpToolCallModel.create({
      agentId: agent.id,
      mcpServerName: "web",
      method: "tools/call",
      toolCall: { id: "t1", name: "web__fetch", arguments: {} },
      toolResult: null,
      sessionId: "chat-1",
      llmToolCallId: "toolu_1",
    });
    await db.insert(schema.openappaSessionsTable).values({
      organizationId,
      actor: "user:a|chat-1",
      sessionId: "user:a|chat-1",
      root: "root-1",
      startDecision: {},
    });
    await db.insert(schema.openappaLabelChangesTable).values([
      change({ event: "session_start", at: 0 }),
      change({
        event: "tool_result",
        at: 1000,
        callId: "call:toolu_1",
        trustAfter: "suspicious",
      }),
    ]);
    // Another session's history stays out.
    await db
      .insert(schema.openappaLabelChangesTable)
      .values(change({ event: "session_start", at: 0, root: "root-other" }));

    const response = await list("chat-1");

    expect(response.statusCode, response.body).toBe(200);
    expect(
      response
        .json()
        .data.map(
          (row: { event: string; tool: string | null; trustAfter: string }) => [
            row.event,
            row.tool,
            row.trustAfter,
          ],
        ),
    ).toEqual([
      ["session_start", null, "trusted"],
      ["tool_result", "web__fetch", "suspicious"],
    ]);
  });

  test("a member reads only the sessions they ran", async ({
    makeMember,
    makeUser,
  }) => {
    caller = await makeUser();
    await makeMember(caller.id, organizationId, { role: MEMBER_ROLE_NAME });
    await db.insert(schema.openappaSessionsTable).values({
      organizationId,
      actor: "user:a|chat-2",
      sessionId: "user:a|chat-2",
      root: "root-2",
      startDecision: {},
    });
    await db.insert(schema.openappaLabelChangesTable).values([
      change({
        event: "session_start",
        at: 0,
        root: "root-2",
        callerId: `user:${caller.id}`,
      }),
      change({
        event: "tool_call",
        at: 1,
        root: "root-2",
        callerId: "user:someone-else",
      }),
    ]);

    const response = await list("chat-2");

    expect(
      response.json().data.map((row: { event: string }) => row.event),
    ).toEqual(["session_start"]);
  });

  test("the rule an environment's own policy holds is quoted only to who may read that environment's policy", async ({
    makeAgent,
    makeMember,
    makeUser,
    makeCustomRole,
    makeInternalMcpCatalog,
  }) => {
    const enabled = config.openappa.enabled;
    config.openappa.enabled = true;
    try {
      const admin = await makeUser();
      await makeMember(admin.id, organizationId, { role: ADMIN_ROLE_NAME });
      const launch = await createRestrictedEnvironment({
        organizationId,
        data: { name: "Launch" },
      });
      await makeInternalMcpCatalog({
        organizationId,
        name: "payments_api",
        environmentId: launch.id,
      });
      await guardrailsPolicyService.update({
        organizationId,
        userId: admin.id,
        content:
          '[policy]\nversion = 2\n[[policy.tool]]\nname = "payments_api__get_invoice"\ndelta = {}\n',
        expectedRevision: 0,
      });
      await guardrailsPolicyService.updateLevel({
        organizationId,
        userId: admin.id,
        environment: launch.id,
        content:
          '[[policy.tool]]\nname = "payments_api__refund_payment"\nrequires = { attention = ["blocked"] }\n',
        expectedRevision: 0,
      });
      await openappaBatteriesService.recompileOrganizations([organizationId]);
      // The call is recorded under the name it was ruled by in Launch.
      const tool = `payments_api.${launch.id}__refund_payment`;
      const agent = await makeAgent({ organizationId });
      await McpToolCallModel.create({
        agentId: agent.id,
        mcpServerName: "payments_api",
        method: "tools/call",
        toolCall: { id: "t1", name: tool, arguments: {} },
        toolResult: null,
        sessionId: "chat-1",
        llmToolCallId: "toolu_1",
      });
      await db.insert(schema.openappaSessionsTable).values({
        organizationId,
        actor: "user:a|chat-1",
        sessionId: "user:a|chat-1",
        root: "root-1",
        startDecision: {},
      });
      await db
        .insert(schema.openappaLabelChangesTable)
        .values(
          change({ event: "tool_result", at: 1, callId: "call:toolu_1" }),
        );
      const quoted = async () =>
        (await list("chat-1")).json().data[0].rule as {
          source: string;
          text: string | null;
        };

      caller = admin;
      expect(await quoted()).toMatchObject({
        source: "root",
        text: expect.stringContaining("payments_api__refund_payment"),
      });

      // Reads everyone's Guardrails log, and has no access to Launch.
      const reader = await makeUser();
      const role = await makeCustomRole(organizationId, {
        permission: { guardrailsLog: ["read", "admin"] },
      });
      await makeMember(reader.id, organizationId, { role: role.role });
      caller = reader;
      expect(await quoted()).toMatchObject({ source: "root", text: null });
    } finally {
      config.openappa.enabled = enabled;
    }
  });

  function change(params: {
    event: "session_start" | "tool_call" | "tool_result";
    at: number;
    root?: string;
    callId?: string;
    callerId?: string;
    trustAfter?: string;
  }) {
    return {
      organizationId,
      root: params.root ?? "root-1",
      sessionId: "user:a|chat-1",
      callerId: params.callerId ?? "user:a",
      createdAt: new Date(Date.UTC(2026, 0, 1) + params.at),
      event: params.event,
      callId: params.callId ?? null,
      trustBefore: "trusted",
      audienceBefore: "public",
      trustAfter: params.trustAfter ?? "trusted",
      audienceAfter: "public",
    };
  }
});
