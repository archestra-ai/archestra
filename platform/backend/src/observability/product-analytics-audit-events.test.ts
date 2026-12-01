import AgentModel from "@/models/agent";
import AuditLogModel from "@/models/audit-log";
import KnowledgeBaseConnectorModel from "@/models/knowledge-base-connector";
import LlmProviderApiKeyModel from "@/models/llm-provider-api-key";
import McpServerModel from "@/models/mcp-server";
import ScheduleTriggerModel from "@/models/schedule-trigger";
import { describe, expect, test } from "@/test";
import { recordProductEvents } from "@/test/product-analytics";
import {
  type AuditEventName,
  AuditEventNameSchema,
  type InsertAuditLog,
} from "@/types";

const posthog = recordProductEvents();

describe("audit rows mirrored as product events", () => {
  test("a created project is attributed to the user who created it", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser();

    await AuditLogModel.create(
      auditRow({
        organizationId: organization.id,
        actorId: user.id,
        action: "project.created",
        after: { id: "project-1", name: "Secret plan" },
      }),
    );

    expect(await posthog.events()).toEqual([
      expect.objectContaining({
        event: "project_created",
        distinct_id: user.id,
        properties: expect.objectContaining({ actor_type: "user" }),
      }),
    ]);
  });

  test("never sends the object's name or other free text", async ({
    makeOrganization,
    makeUser,
    makeAgent,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    const agent = await makeAgent({
      organizationId: organization.id,
      agentType: "agent",
      name: "Payroll helper",
      systemPrompt: "You know every salary",
    });

    await AuditLogModel.create(
      auditRow({
        organizationId: organization.id,
        actorId: user.id,
        action: "agent.created",
        resourceName: agent.name,
        after: await AgentModel.findByIdForAudit(agent.id, organization.id),
      }),
    );

    const [event] = await posthog.events();
    expect(event.event).toBe("agent_created");
    expect(event.properties).toMatchObject({
      agent_type: "agent",
      imported: false,
    });
    expect(JSON.stringify(event)).not.toContain("Payroll helper");
    expect(JSON.stringify(event)).not.toContain("every salary");
  });

  test("reads properties from the snapshots the models record", async ({
    makeOrganization,
    makeUser,
    makeKnowledgeBase,
    makeKnowledgeBaseConnector,
    makeScheduleTrigger,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    const base = { organizationId: organization.id, actorId: user.id };

    const key = await LlmProviderApiKeyModel.create({
      organizationId: organization.id,
      name: "team key",
      provider: "anthropic",
      scope: "org",
    });
    await AuditLogModel.create(
      auditRow({
        ...base,
        action: "llmProviderApiKey.created",
        after: await LlmProviderApiKeyModel.findByIdForAudit(
          key.id,
          organization.id,
        ),
      }),
    );

    const knowledgeBase = await makeKnowledgeBase(organization.id);
    const connector = await makeKnowledgeBaseConnector(
      knowledgeBase.id,
      organization.id,
      { connectorType: "jira" },
    );
    await AuditLogModel.create(
      auditRow({
        ...base,
        action: "connector.created",
        after: await KnowledgeBaseConnectorModel.findByIdForAudit(
          connector.id,
          organization.id,
        ),
      }),
    );

    const trigger = await makeScheduleTrigger({
      organizationId: organization.id,
    });
    await AuditLogModel.create(
      auditRow({
        ...base,
        action: "scheduleTrigger.created",
        after: await ScheduleTriggerModel.findByIdForAudit(
          trigger.id,
          organization.id,
        ),
      }),
    );

    const catalog = await makeInternalMcpCatalog({ serverType: "remote" });
    const server = await makeMcpServer({
      catalogId: catalog.id,
      name: "github",
      serverType: "remote",
    });
    const serverSnapshot = await McpServerModel.findByIdForAudit(
      server.id,
      organization.id,
    );
    await AuditLogModel.create(
      auditRow({ ...base, action: "mcpServer.created", after: serverSnapshot }),
    );
    await AuditLogModel.create(
      auditRow({
        ...base,
        action: "mcpServer.deleted",
        resourceId: server.id,
        before: serverSnapshot,
        after: null,
      }),
    );

    const events = await posthog.events();
    expect(
      events.map(({ event, properties }) => ({ event, properties })),
    ).toEqual([
      {
        event: "llm_provider_api_key_created",
        properties: expect.objectContaining({
          provider: "anthropic",
          scope: "org",
        }),
      },
      {
        event: "knowledge_base_connector_created",
        properties: expect.objectContaining({ connector_type: "jira" }),
      },
      {
        event: "schedule_trigger_created",
        properties: expect.objectContaining({ in_project: false }),
      },
      {
        event: "mcp_server_installed",
        properties: expect.objectContaining({
          serverId: server.id,
          serverName: "github",
          catalogId: catalog.id,
          server_type: "remote",
        }),
      },
      {
        event: "mcp_server_uninstalled",
        properties: expect.objectContaining({
          serverId: server.id,
          serverName: "github",
        }),
      },
    ]);
  });

  test("a remote A2A agent is not counted as an agent", async ({
    makeOrganization,
  }) => {
    const organization = await makeOrganization();

    await AuditLogModel.create(
      auditRow({
        organizationId: organization.id,
        action: "agent.created",
        after: {
          id: "remote-1",
          discoveryMode: "well_known",
          authType: "none",
        },
      }),
    );

    expect(await posthog.events()).toEqual([
      expect.objectContaining({
        event: "a2a_remote_agent_created",
        properties: expect.objectContaining({
          discovery_mode: "well_known",
          auth_type: "none",
        }),
      }),
    ]);
  });

  test("a bulk import counts every object it created", async ({
    makeOrganization,
  }) => {
    const organization = await makeOrganization();

    await AuditLogModel.create(
      auditRow({
        organizationId: organization.id,
        action: "skill.imported",
        after: {
          created: [
            { id: "skill-1", name: "first" },
            { id: "skill-2", name: "second" },
          ],
          skipped: [],
        },
      }),
    );
    await AuditLogModel.create(
      auditRow({
        organizationId: organization.id,
        action: "plugin.created",
        after: {
          created: [{ id: "plugin-1", displayName: "one" }],
          failed: [],
        },
      }),
    );

    const events = await posthog.events();
    expect(
      events.map(({ event, properties }) => [event, properties.skillId]),
    ).toEqual([
      ["skill_created", "skill-1"],
      ["skill_created", "skill-2"],
      ["plugin_created", undefined],
    ]);
    expect(events[0].properties.imported).toBe(true);
  });

  test("a bulk uninstall counts the servers it removed", async ({
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const kept = { id: "server-1", name: "github", serverType: "remote" };
    const removed = { id: "server-2", name: "jira", serverType: "remote" };

    await AuditLogModel.create(
      auditRow({
        organizationId: organization.id,
        action: "mcpServer.bulk_deleted",
        before: { mcpServers: [kept, removed] },
        after: { mcpServers: [kept] },
      }),
    );

    const events = await posthog.events();
    expect(
      events.map(({ event, properties }) => [event, properties.serverId]),
    ).toEqual([["mcp_server_uninstalled", "server-2"]]);
  });

  test("an API key acts as its owner; a service account as the installation", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser();

    await AuditLogModel.create(
      auditRow({
        organizationId: organization.id,
        actorId: user.id,
        actorType: "api_key",
        action: "team.created",
      }),
    );
    await AuditLogModel.create(
      auditRow({
        organizationId: organization.id,
        actorId: null,
        actorType: "service_account",
        action: "team.created",
      }),
    );

    const [byKey, byServiceAccount] = await posthog.events();
    expect(byKey.distinct_id).toBe(user.id);
    expect(byKey.properties.actor_type).toBe("api_key");
    expect(byServiceAccount.distinct_id).toBe(
      byServiceAccount.properties.instance_id,
    );
    expect(byServiceAccount.properties.actor_type).toBe("service_account");
  });

  test("failed and denied attempts, and other actions, are not mirrored", async ({
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const base = { organizationId: organization.id };

    await AuditLogModel.create(
      auditRow({ ...base, action: "project.created", outcome: "failure" }),
    );
    await AuditLogModel.create(
      auditRow({ ...base, action: "project.created", outcome: "denied" }),
    );
    await AuditLogModel.create(
      auditRow({ ...base, action: "project.updated" }),
    );
    await AuditLogModel.create(auditRow({ ...base, action: "auth.signed_in" }));

    expect(await posthog.events()).toEqual([]);
  });

  test("every main object's creation has an event", async ({
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const mirrored: Partial<Record<AuditEventName, string>> = {
      "project.created": "project_created",
      "app.created": "app_created",
      "agent.created": "agent_created",
      "agent.imported": "agent_created",
      "llmProviderApiKey.created": "llm_provider_api_key_created",
      "virtualApiKey.created": "virtual_api_key_created",
      "apiKey.created": "api_key_created",
      "mcpServer.created": "mcp_server_installed",
      "mcpServer.deleted": "mcp_server_uninstalled",
      "internalMcpCatalog.created": "mcp_catalog_item_created",
      "knowledgeBase.created": "knowledge_base_created",
      "connector.created": "knowledge_base_connector_created",
      "skill.created": "skill_created",
      "plugin.created": "plugin_created",
      "scheduleTrigger.created": "schedule_trigger_created",
      "costExport.created": "cost_export_created",
      "blobProvider.created": "blob_provider_created",
      "modelPool.created": "model_pool_created",
      "autoRouter.created": "auto_router_created",
      "environment.created": "environment_created",
      "team.created": "team_created",
      "member.created": "member_created",
      "invitation.created": "invitation_created",
      "serviceAccount.created": "service_account_created",
      "oauthClient.created": "oauth_client_created",
      "identityProvider.created": "identity_provider_created",
      "limit.created": "limit_created",
      "hook.created": "hook_created",
      "role.created": "role_created",
      "skillShareLink.created": "skill_share_link_created",
      "openappaBatteryInstall.created": "openappa_battery_installed",
      "auth.signed_up": "user_signed_up",
    };

    for (const action of AuditEventNameSchema.options) {
      await AuditLogModel.create(
        auditRow({ organizationId: organization.id, action, after: {} }),
      );
    }

    const events = await posthog.events();
    expect(events.map((event) => event.event)).toEqual(
      AuditEventNameSchema.options.flatMap((action) => mirrored[action] ?? []),
    );
  });
});

function auditRow(
  overrides: Partial<InsertAuditLog> &
    Pick<InsertAuditLog, "organizationId" | "action">,
): InsertAuditLog {
  return {
    actorId: null,
    actorType: "user",
    actorName: null,
    actorEmail: null,
    outcome: "success",
    occurredAt: new Date(),
    resourceType: null,
    resourceId: null,
    before: null,
    after: {},
    httpMethod: "POST",
    httpPath: "/api/test",
    httpRoute: "/api/test",
    httpStatus: 200,
    sourceIp: null,
    userAgent: null,
    ...overrides,
  };
}
