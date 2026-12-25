import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import { vi } from "vitest";
import { beforeEach, describe, expect, test } from "@/test";
import { recordProductEvents } from "@/test/product-analytics";
import type { Agent } from "@/types";
import { type ArchestraContext, executeArchestraTool } from ".";

// Metric registration needs the server's OpenMetrics registry.
vi.mock("@/observability");

const toolName = (shortName: string) =>
  `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${shortName}`;

const posthog = recordProductEvents();

/**
 * Objects created through Archestra MCP tools (chat, external MCP clients)
 * must reach product analytics like the ones created over /api.
 */
describe("product events for objects created through Archestra tools", () => {
  let testAgent: Agent;
  let userId: string;
  let context: ArchestraContext;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    userId = user.id;
    await makeMember(user.id, organization.id, { role: "admin" });
    testAgent = await makeAgent({
      agentType: "agent",
      organizationId: organization.id,
    });
    context = {
      agent: { id: testAgent.id, name: testAgent.name },
      userId: user.id,
      organizationId: organization.id,
    };
  });

  /** The audit row behind an event is written after the tool returns. */
  async function eventsNamed(event: string, count: number) {
    return await vi.waitFor(async () => {
      const events = (await posthog.events()).filter(
        (sent) => sent.event === event,
      );
      expect(events).toHaveLength(count);
      return events;
    });
  }

  test("create_mcp_gateway reports the kind of agent it created", async () => {
    const result = await executeArchestraTool(
      toolName("create_mcp_gateway"),
      { name: "Payments gateway" },
      context,
    );
    expect(result.isError).toBe(false);

    const [event] = await eventsNamed("agent_created", 1);
    expect(event.distinct_id).toBe(userId);
    expect(event.properties).toMatchObject({
      actor_type: "user",
      agent_type: "mcp_gateway",
      imported: false,
    });
    expect(JSON.stringify(event)).not.toContain("Payments gateway");
  });

  test("deploy_mcp_server reports an install once, not again for a repeat call", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId: context.organizationId,
    });
    const deploy = () =>
      executeArchestraTool(
        toolName("deploy_mcp_server"),
        { catalogId: catalog.id, scope: "personal" },
        context,
      );

    const first = await deploy();
    expect(first.isError).toBe(false);
    const [event] = await eventsNamed("mcp_server_installed", 1);
    expect(event.properties).toMatchObject({
      serverId: (first.structuredContent as { id: string }).id,
      catalogId: catalog.id,
      scope: "personal",
      server_type: catalog.serverType,
    });

    const repeat = await deploy();
    expect(repeat.isError).toBe(false);
    expect(repeat.structuredContent).toMatchObject({ created: false });
    // A later event proves the repeat call's audit window has passed.
    await executeArchestraTool(
      toolName("create_mcp_gateway"),
      { name: "After the repeat" },
      context,
    );
    await eventsNamed("agent_created", 1);
    await eventsNamed("mcp_server_installed", 1);
  });

  test("create_hook reports the hook once, through its audit row", async () => {
    const result = await executeArchestraTool(
      toolName("create_hook"),
      {
        agent_id: testAgent.id,
        event: "pre_tool_use",
        file_name: "check.py",
        content: "import sys\nsys.exit(0)\n",
      },
      context,
    );
    expect(result.isError).toBe(false);

    const [event] = await eventsNamed("hook_created", 1);
    expect(event.distinct_id).toBe(userId);
    expect(event.properties).toMatchObject({
      actor_type: "user",
      event: "pre_tool_use",
    });
  });
});
