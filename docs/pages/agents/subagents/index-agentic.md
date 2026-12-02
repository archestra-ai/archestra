## Subagent Assignment

Configure subagents on a parent agent under **Tools, Skills & Knowledge → Subagents** (or on an [MCP Gateway](/docs/mcp/gateway#subagents) under **Settings → Agents**):

- **Manual:** Assign specific local agents. Automated runs with no signed-in person use only explicitly assigned agents.
- **All agents:** Include every local agent the signed-in person can access in the same [environment](/docs/admin/environments), including agents created later. Use **Exclude a local agent** to omit specific agents. External agents are never added automatically.
- **External agents:** Add A2A agents after the parent agent is created. See [External Agents](/docs/agents/subagents/external).
- Subagents must share the parent agent's environment.

## Agent Runtime Delegation Rules

- Routing modes (**Round robin**, **Weighted round robin**, **Random**) apply only to assigned subagents with a [dedicated runtime](/docs/agents/runtime). Non-runtime subagents are always selected directly by the model.
- **Weighted round robin** accepts integer weights from `1` to `1000` and requires **Manual** mode. Switching to **All agents** falls back to **Round robin**.
- When load balancing is enabled, retriable launch failures retry twice on the same subagent before failing over across the remaining runtime subagents.

## Fork Model Tiers and Key Resolution

- Configure **Fast model** and **Smart model** under **Settings → Agents**. These settings apply to every agent, can use any provider, and are separate from an [auto router's](/docs/llm-proxy/auto-routing) own fast and smart tiers.
- A **Normal** fork of an agent on an auto router is routed by that router. Unset tiers fall back to the provider's latest small model for **Fast** and latest flagship model for **Smart**.
- A fork inherits the parent's tools and instructions, has no conversation history, and cannot fork again.
- Key resolution order: the parent agent's key if it serves the tier's model, then a key the signed-in person can use for that model, then the provider default for that tier on the parent's key, and finally the parent agent's own model.

## Guardrails Constraints

- **Structured answers:** Every field in the schema must be bounded (numeric range, boolean, or enum). Free text is rejected, mismatched output returns an error instead of raw text, and external A2A agents cannot return structured answers.
- **Accept or discard:** Answers that do not change the parent's trust or audience return directly. Discarded answers cannot be recovered; the parent must delegate again. Subagents with a dedicated runtime and nested subagents are refused untrusted reads instead of holding an answer.
