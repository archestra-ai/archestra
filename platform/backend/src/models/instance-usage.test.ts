import { BUILT_IN_AGENT_IDS } from "@archestra/shared";
import { ARCHESTRA_DOCS_CATALOG_ID } from "@/services/docs-mcp-tool-names";
import { expect, test } from "@/test";
import AgentModel from "./agent";
import InstanceUsageModel from "./instance-usage";
import LlmProviderApiKeyModel from "./llm-provider-api-key";

test("counts entities across the instance", async ({
  makeOrganization,
  makeUser,
  makeTeam,
  makeAgent,
  makeMcpServer,
}) => {
  const organization = await makeOrganization();
  const before = await InstanceUsageModel.getEntityCounts();

  const user = await makeUser();
  await makeTeam(organization.id, user.id);
  await makeAgent({
    organizationId: organization.id,
    agentType: "mcp_gateway",
  });
  await makeAgent({
    organizationId: organization.id,
    agentType: "llm_proxy",
    isDefault: true,
  });
  await makeAgent({
    organizationId: organization.id,
    agentType: "agent",
    systemPrompt: "You are a test agent",
  });
  await makeMcpServer();
  // Two keys for the same provider count as one connected provider.
  for (const name of ["first", "second"]) {
    await LlmProviderApiKeyModel.create({
      organizationId: organization.id,
      name,
      provider: "anthropic",
      scope: "org",
    });
  }

  const after = await InstanceUsageModel.getEntityCounts();

  expect(after.users - before.users).toBe(1);
  expect(after.teams - before.teams).toBe(1);
  expect(after.mcpGateways - before.mcpGateways).toBe(1);
  expect(after.llmProxies - before.llmProxies).toBe(1);
  expect(after.agents - before.agents).toBe(1);
  expect(after.mcpServers - before.mcpServers).toBe(1);
  expect(after.llmProviders - before.llmProviders).toBe(1);
});

test("excludes soft-deleted agents", async ({
  makeOrganization,
  makeAgent,
}) => {
  const organization = await makeOrganization();
  const agent = await makeAgent({
    organizationId: organization.id,
    agentType: "mcp_gateway",
  });
  const before = await InstanceUsageModel.getEntityCounts();

  await AgentModel.delete(agent.id);

  const after = await InstanceUsageModel.getEntityCounts();
  expect(before.mcpGateways - after.mcpGateways).toBe(1);
});

test("names the providers and connector types in use", async ({
  makeOrganization,
  makeKnowledgeBase,
  makeKnowledgeBaseConnector,
  makeScheduleTrigger,
  makeServiceAccount,
}) => {
  const organization = await makeOrganization();
  const before = await InstanceUsageModel.getEntityCounts();

  for (const provider of ["openai", "anthropic", "anthropic"] as const) {
    await LlmProviderApiKeyModel.create({
      organizationId: organization.id,
      name: `${provider}-${crypto.randomUUID()}`,
      provider,
      scope: "org",
    });
  }
  const knowledgeBase = await makeKnowledgeBase(organization.id);
  await makeKnowledgeBaseConnector(knowledgeBase.id, organization.id, {
    connectorType: "jira",
  });
  await makeScheduleTrigger({ organizationId: organization.id });
  await makeServiceAccount(organization.id);

  const after = await InstanceUsageModel.getEntityCounts();

  expect(after.llmProviderNames).toEqual(["anthropic", "openai"]);
  expect(after.llmProviders).toBe(2);
  expect(after.knowledgeBaseConnectorTypes).toEqual(["jira"]);
  expect(after.knowledgeBaseConnectors - before.knowledgeBaseConnectors).toBe(
    1,
  );
  expect(after.scheduleTriggers - before.scheduleTriggers).toBe(1);
  expect(after.serviceAccounts - before.serviceAccounts).toBe(1);
  expect(after.chatopsProviders).toEqual([]);
});

test("user-created counts leave out what the platform seeds", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeAgent,
  makeApp,
  makeSkill,
  makeMcpServer,
  makeInternalMcpCatalog,
}) => {
  const organization = await makeOrganization();
  const user = await makeUser();
  await makeMember(user.id, organization.id);
  const before = await InstanceUsageModel.getEntityCounts();

  // Seeded: "My Assistant", "My Gateway", a built-in agent, a built-in
  // skill, a demo app and a docs MCP server install. Every app also gets a
  // backing MCP server install, which only the app count reflects.
  const member = { userId: user.id, organizationId: organization.id };
  await AgentModel.ensurePersonalChatAgent(member);
  await AgentModel.ensurePersonalMcpGateway(member);
  await makeAgent({
    organizationId: organization.id,
    agentType: "agent",
    builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.CHAT_TITLE_GENERATION },
  });
  await makeSkill(organization.id, {
    sourceType: "built_in",
    sourceRef: "builtin:test",
  });
  await makeApp({
    organizationId: organization.id,
    authorId: user.id,
    templateId: "default-app:demo-task-tracker",
  });
  const docsCatalog = await makeInternalMcpCatalog({
    id: ARCHESTRA_DOCS_CATALOG_ID,
  });
  await makeMcpServer({ catalogId: docsCatalog.id });

  // Made by people: one of each.
  await makeAgent({ organizationId: organization.id, agentType: "agent" });
  await makeAgent({
    organizationId: organization.id,
    agentType: "mcp_gateway",
  });
  await makeSkill(organization.id);
  await makeApp({ organizationId: organization.id, authorId: user.id });
  await makeMcpServer();

  const after = await InstanceUsageModel.getEntityCounts();

  expect(after.agents - before.agents).toBe(3);
  expect(after.userCreatedAgents - before.userCreatedAgents).toBe(1);
  expect(after.mcpGateways - before.mcpGateways).toBe(2);
  expect(after.userCreatedMcpGateways - before.userCreatedMcpGateways).toBe(1);
  expect(after.skills - before.skills).toBe(2);
  expect(after.userCreatedSkills - before.userCreatedSkills).toBe(1);
  expect(after.apps - before.apps).toBe(2);
  expect(after.userCreatedApps - before.userCreatedApps).toBe(1);
  expect(after.mcpServers - before.mcpServers).toBe(4);
  expect(after.userCreatedMcpServers - before.userCreatedMcpServers).toBe(1);
});
