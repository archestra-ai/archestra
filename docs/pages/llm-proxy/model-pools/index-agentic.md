## Create a Pool

- Manage model pools in code with the [Archestra Terraform provider](https://registry.terraform.io/providers/archestra-ai/archestra/latest/docs/resources/model_pool).

## Who Can Use a Pool

- Adding a pool to a virtual key or OAuth client, under **Model pools**, needs [`llmModel:update`](/docs/reference/permissions#llmModel:update).

## Use a Pool

- In Claude Code, pick a pool not named after a Claude model with `claude --model gpt-6.1-sol`.
- An agent on an [Agent Runtime](/docs/agents/runtime) on a pool stores one member as the key and model its runs start on: the first one whoever saves the agent can use whose key lists its model, with Bedrock members last. The run's coding agent keeps asking for that model, and the proxy sends those requests through the pool, whatever its members are by then. A request for any other model, even another member's, stays on the run's one key.
- Saving the agent is refused, naming the members, when the runtime can't run one of them, and so is starting a run once the pool gains such a member. Claude Code runs Anthropic models and Claude models on Bedrock; when it starts on a Bedrock member, every member must be a Claude model on Bedrock. Codex runs OpenAI models. An auto router can't be picked.
- A run uses the pool when it runs on the account the agent sets. A run on a personal subscription, or on a key and model a person picked for their own runs, doesn't.
- Pick the pool again when the member the runs start on leaves it: until then a run fails to start, with a message that says so.

## See Which Member Answered

- To see a failover before a real outage, change the order 1 member's model to an ID that doesn't exist and send a request. The log shows the failed try and the answer from order 2. Then put the model back. Pick a member that isn't on Azure AI Foundry for this: such a key can refuse a model it doesn't list.

## Mixing Providers

- Provider-hosted tools, structured output, non-text output, provider cache references, and custom Gemini safety settings fail on a mixed pool. Use a pool on one provider for those.
- Prompt caching hints and thinking blocks are dropped on members that don't speak Anthropic's API, except Claude models on Bedrock. Each member uses its own reasoning defaults, so leave room in the output limit for models that think before answering.
- Responses clients, such as Codex and OpenCode, need every member on OpenAI, Azure AI Foundry, or GitHub Copilot, and must send the full conversation in each request. Bedrock Converse clients need a Bedrock-only pool.
