## Create a Pool

- Manage model pools in code with the [Archestra Terraform provider](https://registry.terraform.io/providers/archestra-ai/archestra/latest/docs/resources/model_pool).

## Who Can Use a Pool

- Adding a pool to a virtual key or OAuth client, under **Model pools**, needs [`llmModel:update`](/docs/reference/permissions#llmModel:update).

## Use a Pool

- In Claude Code, pick a pool not named after a Claude model with `claude --model gpt-6.1-sol`.
- An agent on an [Agent Runtime](/docs/agents/runtime) can't pick a pool, but its requests go through one when the agent's model has the pool's name and its provider key is one of the pool's members.

## See Which Member Answered

- To see a failover before a real outage, change the order 1 member's model to an ID that doesn't exist and send a request. The log shows the failed try and the answer from order 2. Then put the model back.

## Mixing Providers

- Provider-hosted tools, structured output, non-text output, provider cache references, and custom Gemini safety settings fail on a mixed pool. Use a pool on one provider for those.
- Prompt caching hints and thinking blocks are dropped on members that don't speak Anthropic's API, except Claude models on Bedrock. Each member uses its own reasoning defaults, so leave room in the output limit for models that think before answering.
- Responses clients, such as Codex and OpenCode, need every member on OpenAI, Azure AI Foundry, or GitHub Copilot, and must send the full conversation in each request. Bedrock Converse clients need a Bedrock-only pool.
