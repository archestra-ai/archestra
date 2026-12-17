---
title: Cost Management
description: How Archestra prices every model call, and how to cap spend or export costs
order: 7
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Every model call through Archestra—from [Chat](/docs/chat), [Agents](/docs/agents), or an external tool using the [LLM Proxy](/docs/llm-proxy)—is metered as it finishes. Break down spend and token usage across your organization in [Usage](/docs/insights/usage), cap spend, tokens, or requests in [Limits](/docs/llm-proxy/cost-controls/limits) before a runaway loop or shared key drives up your bill, and send the numbers to your FinOps tools with [Export Costs](/docs/llm-proxy/cost-controls/exports).

![Usage showing API spend, subscription usage estimate, requests, tokens, and the cost explorer](/docs/automated_screenshots/llm-proxy_costs.webp)

<span id="track-spending"></span><span id="statistics"></span><span id="proxy-cost-attribution"></span><span id="per-user-usage"></span><span id="per-app-cost"></span><span id="per-skill-cost"></span><span id="attributing-external-proxy-traffic"></span><span id="my-usage"></span><span id="usage-limits"></span><span id="set-a-budget"></span><span id="limit-spend"></span><span id="default-user-limits"></span><span id="limit-cleanup"></span><span id="limit-requests-and-tokens-per-minute"></span>

## Subscription vs Metered Cost

<span id="subscription-vs-metered-cost"></span>

Archestra separates per-token API charges from flat-rate subscription traffic so subscription usage never inflates your reported bill or triggers a dollar spend cap. Both [Usage](/docs/insights/usage) and [Limits](/docs/llm-proxy/cost-controls/limits) use this distinction:

| Credential | Counted as | Why |
| --- | --- | --- |
| Claude subscription (`sk-ant-oat01-...` or OAuth), ChatGPT Plus/Pro (Codex OAuth), GitHub Copilot, Microsoft 365 Copilot, Zhipu AI Coding Plan | **Subscription (`$0` billed)** | Covered by a flat monthly seat. Archestra records `$0` toward **API spend** and [spend limits](/docs/llm-proxy/cost-controls/limits), and tracks what those tokens would have cost at list API rates under **Subscription usage estimate**. |
| Provider API keys (`sk-ant-api03-...`, `sk-...`, Gemini, Bedrock, Vertex AI, Azure, Mistral, Cohere, DeepSeek, Groq, Fireworks, Together, xAI, Cerebras, OpenRouter, vLLM, Ollama) | **Metered (billed at token prices)** | Billed per token. Counts toward **API spend** and [spend limits](/docs/llm-proxy/cost-controls/limits). |

Both metered and subscription traffic count toward [token and request limits](/docs/llm-proxy/cost-controls/limits).

- **Override on a credential:** when adding or editing a key in **Credentials → LLM Provider API Keys**, set **Cost tracking** to **Metered (per-token billing)** or **Subscription (included in plan)**. Leave it on **Automatic (detect from key)** to use the table above.
- **Paid overage on a subscription:** if an Anthropic subscription exhausts its plan window and spills into paid Extra Usage (`anthropic-ratelimit-unified-overage-status: active`), Archestra counts that call as metered spend.
- **Disable automatic detection:** set [`ARCHESTRA_LLM_COST_SUBSCRIPTION_AUTODETECT=false`](/docs/admin/deployment/configuration#ARCHESTRA_LLM_COST_SUBSCRIPTION_AUTODETECT) so only credentials explicitly marked **Subscription** are excluded from metered spend.

## Where Token Prices Come From

<span id="model-pricing"></span><span id="prompt-caching"></span>

Archestra syncs per-million-token prices (input, output, cache read, and cache write) for common models automatically.

- **Sync gaps:** if a later sync has no price for a model that had one, Archestra keeps the last synced price. A model does not fall back to the default price because a provider's catalog briefly left it out.
- **OpenRouter:** when OpenRouter returns `usage.cost` on a response, Archestra records that exact amount instead of recalculating from the price table.
- **Router models:** a router such as OpenRouter's `openrouter/auto` picks a model for each request and has no price of its own. When the reply names the model that answered and that model has a price, Archestra prices the request as that model. Limits on the router model still count the request.
- **Custom or self-hosted models:** go to **Models**, edit the model, and open its **Pricing** tab to view or set rates per million tokens (see [Model Pricing, Limits, and Modalities](/docs/llm-proxy/providers#model-pricing-limits-and-modalities)). Until you set a price, Archestra charges `$50` per million input and output tokens, or `$30` for `mini`, `nano`, and `haiku` models. vLLM and Ollama models cost `$0`.
- **Prompt caching:** cached input tokens are priced at the model's cache read and cache write rates.

### When a Price Is Missing

A request runs even when its model lacks a price for some of the tokens it uses. Archestra estimates the missing rate and charges the request in full. The spend then shows **Includes estimates** in [Limits](/docs/llm-proxy/cost-controls/limits) and on the virtual key's spend cap.

- **Cache tokens:** Archestra charges a cache read at half the model's input price, and a cache write at the full input price. Anthropic, Amazon Bedrock, OpenAI, Gemini, and DeepSeek models get their provider's standard cache rates instead.
- **Input or output:** when a provider key lists prices for a model but leaves out its input or output rate, Archestra uses the model's own price.
- **To correct an estimate:** set the missing price on the model, then [recompute its past costs](#recompute-past-costs-after-a-price-change).
- **Limits flagged by an earlier release:** a limit that an earlier release blocked for an unpriced request now blocks only on its spend. It keeps **Includes estimates** until you [reset it](/docs/llm-proxy/cost-controls/limits#reset-a-spend-limit) or its window ends. Those requests did not record which limits they were charged to, so recompute cannot clear it.

Audio calls, and Azure image calls and file uploads, have no price. Archestra does not estimate them: they record no cost and do not count toward spend. Instead, a hard spend limit that covers them refuses the request. A forwarded provider call, such as creating a batch, has no model to match, so any hard spend limit refuses it.

### Block Unpriced Models

The estimate keeps requests running, but it can be far from what a model really costs. If you would rather nothing runs on a guess, go to **Settings → LLM** and turn on **Block unpriced models**. It is off by default.

When it is on, the LLM proxy refuses a request to a model with no input or output price with `403 Forbidden`, before the request reaches the provider. The error names the model and says that an administrator must set its price. To let the model through, set its price under **Models**. A price of `0` is fine for a free model.

- **Ollama models** are priced at `$0` until you set a price, so they are not blocked. **vLLM models** with no price are blocked.
- **OpenRouter's routers** (`openrouter/auto` and other `openrouter/` models) are not blocked. Each of their requests is charged at the cost OpenRouter reports, or as the model that answered. Other providers' routers are blocked until you give them a price.
- **Model pools** skip a member whose model has no price and try the next one. A pool with no priced member is refused.
- **Media calls** (images, audio, file uploads) are not affected. Their prices work differently, as described above.

## Recompute Past Costs After a Price Change

A new price applies to new requests at once. To correct requests already recorded at a wrong or `$0` price, recompute them when you save the price, and [Usage](/docs/insights/usage) and [Limits](/docs/llm-proxy/cost-controls/limits) show what they should have cost.

1. Go to **Models**, edit the model, and open **Pricing**.
2. Set the new prices.
3. Under **Apply new prices to**, pick **Requests since a date** or **All recorded requests**. For a date, drag the start on the cost chart, pick a preset, or pick an exact date and time. Days recorded at `$0` are flagged under the chart.
4. Check the strip above the options: how many requests change, their cost before and after, and how many users are affected. Then click **Save Changes**.

The recompute runs in the background. Reopen **Pricing** to see its progress and, when it finishes, how many requests changed. It needs [`llmModel:update`](/docs/reference/permissions#llmModel:update) on the model.

- **OpenRouter:** past requests keep their recorded cost, because many of them carry the amount OpenRouter actually charged.
- **LiteLLM:** when your LiteLLM gateway prices a model per API key, set a custom input and output price first (and cache prices, if its requests used the cache). Every recomputed request uses those prices.
- **Limits:** recompute also corrects the spend limits a request was charged to, while the charge is still in their current window. Subscription requests stay `$0` billed.
