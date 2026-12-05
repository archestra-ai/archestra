/**
 * Instance-wide entity counts reported with analytics heartbeats.
 */
export type InstanceEntityCounts = {
  users: number;
  teams: number;
  /** Internal agents (agentType = 'agent'). */
  agents: number;
  /** Legacy profiles (agentType = 'profile'). */
  profiles: number;
  /** MCP gateways (agentType = 'mcp_gateway'). */
  mcpGateways: number;
  /** LLM proxies (agentType = 'llm_proxy'). */
  llmProxies: number;
  /** Distinct LLM providers with at least one configured API key. */
  llmProviders: number;
  /** Which providers those are, e.g. ["anthropic", "openai"]. */
  llmProviderNames: string[];
  virtualApiKeys: number;
  mcpServers: number;
  conversations: number;
  skills: number;
  apps: number;
  knowledgeBases: number;
  projects: number;
  knowledgeBaseConnectors: number;
  /** Distinct connector types in use, e.g. ["github", "jira"]. */
  knowledgeBaseConnectorTypes: string[];
  scheduleTriggers: number;
  /** Chat channels and DMs bound to an agent. */
  chatopsBindings: number;
  /** Chat providers with at least one binding, e.g. ["slack"]. */
  chatopsProviders: string[];
  costExports: number;
  plugins: number;
  environments: number;
  modelPools: number;
  autoRouters: number;
  /** Agent Runtime turns ever started. */
  agentRuns: number;
  serviceAccounts: number;
  a2aRemoteAgents: number;
  identityProviders: number;
  limits: number;
  hooks: number;
  /**
   * The counts below leave out rows the platform seeds on its own (built-in
   * agents, each member's "My Assistant" and "My Gateway", built-in skills,
   * demo apps, and the docs/built-in MCP servers), so a fresh instance that
   * nobody has used reports zero.
   */
  userCreatedAgents: number;
  userCreatedMcpGateways: number;
  userCreatedMcpServers: number;
  userCreatedSkills: number;
  userCreatedApps: number;
};
