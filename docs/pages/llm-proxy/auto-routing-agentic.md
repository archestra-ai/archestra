<span id="how-it-picks-a-model"></span>

## How It Picks a Model

The decision model (Jev by default) does not pick the model. It scores the session's opening context, and Archestra's fitted routing plan combines those scores with your traffic history, model prices, and daily budget:

1. **Score the opening turn:** on a session's first request, the decision model estimates the probability that fast, normal, or smart is the weakest tier that can finish the whole session as well as a frontier model, plus the chance that context will grow past roughly 100,000 tokens.
2. **Estimate cost and quality per tier:** using a plan fitted from past sessions, Archestra predicts token usage, long-context exposure, and expected cost on each of your three models.
3. **Allocate budget where it buys the most quality:** the plan picks the tier that maximizes expected quality within your daily budget.
4. **Pin the session:** follow-up turns reuse the saved choice without calling the decision model again.

## Calling from Code and Client Constraints

:::tabs
@tab Python
```python
from openai import OpenAI

client = OpenAI(
    base_url="https://<archestra-host>/v1/unified-model",
    api_key="<virtual-key>",
)

response = client.chat.completions.create(
    model="auto:support",
    messages=[{"role": "user", "content": "Why did my invoice double this month?"}],
    extra_headers={"X-Archestra-Session-Id": "support-ticket-4821"},
)
```

@tab TypeScript
```typescript
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://<archestra-host>/v1/unified-model",
  apiKey: process.env.ARCHESTRA_VIRTUAL_KEY,
});

const response = await client.chat.completions.create(
  {
    model: "auto:support",
    messages: [{ role: "user", content: "Why did my invoice double this month?" }],
  },
  { headers: { "X-Archestra-Session-Id": "support-ticket-4821" } },
);
```
:::

- Granted routers appear in `/v1/unified-model/models` and work on `/v1/unified-model/chat/completions` and `/v1/unified-model/responses`. Calling a router not granted to the credential returns `403`.
- Native provider routes (`/v1/anthropic`, `/v1/openai`, and others) return `400` for router names. Clients pinned to a native route, such as Claude Code on Anthropic, cannot call an auto router directly.
- An agent or chat with an explicit model or model pool is never routed, and Agent Runtime agents are not routed. A [forked subagent](/docs/agents/subagents#fork-the-agent) of a routed agent uses the same router only when it runs on **Normal**.
- Each tier points to one provider key and model and does not fail over across keys the way a [model pool](/docs/llm-proxy/model-pools) does.

<span id="daily-budget-and-presets"></span>

## Budget Presets and Decision Model

- **Cost-efficient:** highest spend where the fast model still serves two thirds of sessions.
- **Intelligence:** lowest spend where the smart model serves two thirds of sessions.
- **Balanced:** halfway in cost between the two.
- **Custom:** fixed daily target in USD.

<span id="decision-model"></span>Each router picks an organization-wide key and one of its decision models: Jev (the default, on the organization's primary Jev key), any OpenRouter decision model, a Microsoft-Decision deployment on Azure Foundry, OpenAI `gpt-6-luna`, or Gemini `gemini-decision-1`. Model sync marks these with the `decisions` output, and decision-only models stay out of chat pickers. Changing the decision model resets what that router has learned, and a custom decision model starts cold instead of reading the organization's shared past-session pool.

## How Sessions Stay Sticky

- **Sending a session ID:** pass `X-Archestra-Session-Id` from your own apps. It is required when continuing a `/v1/unified-model/responses` conversation with `previous_response_id`; omitting it returns `400`. Archestra automatically reads session IDs sent by Open WebUI, Codex, OpenCode, Pi, and Claude.
- **Without a session ID:** Archestra derives one from the virtual key, opening user message, initial instructions, and tool names. Changing initial instructions or the tool list produces a new routing decision.
- **What goes to the decision model:** a clipped excerpt of the opening user message and system instructions, plus tool names, with common API keys, bearer tokens, and opaque secrets redacted first. Tool schemas, tool results, and follow-up turns are never sent.
- **Housekeeping bypass:** tool-free housekeeping requests (such as OpenCode session title generation) route straight to the **Fast** tier without calling the decision model and without pinning or altering the session's routed tier.
- **Plan refits:** a background job fits a new versioned plan from completed sessions at least once a day, and within about a minute after you edit a router.

## Test and Simulate Through the API

Use the [Auto Routing API](/docs/reference/api/llm-proxy/auto-routing) to test routing choices and budgets without executing an LLM call or publishing a plan:

- **Dry-run a prompt ([`POST /api/auto-routing/routers/{id}/preview`](/docs/reference/api/llm-proxy/auto-routing#tag/auto-routing/POST/api/auto-routing/routers/{id}/preview)):** scores plain opening `text` or a full Chat Completions, Responses, or Anthropic Messages `request` body against the active plan. Needs [`llmProxy:update`](/docs/reference/permissions#llmProxy:update).
- **Simulate a budget or traffic change ([`POST /api/auto-routing/routers/{id}/simulate`](/docs/reference/api/llm-proxy/auto-routing#tag/auto-routing/POST/api/auto-routing/routers/{id}/simulate)):** fits a candidate plan for a different budget, preset, or `volumeMultiplier` without publishing it. Needs [`llmProxy:read`](/docs/reference/permissions#llmProxy:read).
- **Inspect or refit a plan:** call [`GET /api/auto-routing/routers/{id}/diagnostics`](/docs/reference/api/llm-proxy/auto-routing#tag/auto-routing/GET/api/auto-routing/routers/{id}/diagnostics) for per-session routes at a target budget, or [`POST /api/auto-routing/routers/{id}/replan`](/docs/reference/api/llm-proxy/auto-routing#tag/auto-routing/POST/api/auto-routing/routers/{id}/replan) to trigger a refit immediately.
- **Read a saved decision:** call [`GET /api/llm-proxy-logs/{logId}/auto-routing`](/docs/reference/api/llm-proxy/logs#tag/llm-proxy-logs/GET/api/llm-proxy-logs/{logId}/auto-routing) to fetch the router, chosen model and tier, reason, and expected cost without calling Jev again.

## Learning From Past Sessions

Every router with **Learn from past sessions** enabled and the default decision model reads from the organization's shared pool of scored past proxy sessions:

1. **Scan:** reads the last 35 days of proxy logs and counts eligible sessions by API and client. Runs automatically when auto routing is enabled and again if the last scan is older than a day. Costs nothing.
2. **Score:** started from the **Past sessions** card with a spending limit, billed to the organization-wide Jev key pinned when the run starts. **Stop** ends a run early while keeping already-scored sessions.

A router publishes its first plan once it has **200 finished sessions of its own**, or once its own and scored past sessions together reach [`ARCHESTRA_AUTO_ROUTING_MIN_SESSIONS`](/docs/admin/deployment/configuration#ARCHESTRA_AUTO_ROUTING_MIN_SESSIONS) (default `1000`, provided enough past sessions are scored to start sooner than 200 live sessions). Until a router's own traffic spans a week, its daily volume is sized from the pool's daily load multiplied by its **Expected traffic** factor (`expectedTrafficFactor`, `1×` by default). Only sessions with a client-supplied session ID that are logged and not end-to-end encrypted are used.

## When It Falls Back to the Normal Model

Archestra routes a session to the **Normal** tier whenever it cannot make a reliable decision, and keeps that fallback for the session:

| Condition | What happens |
| --- | --- |
| **Cold start** | Fewer than 200 finished sessions of its own and not enough scored past sessions to clear [`ARCHESTRA_AUTO_ROUTING_MIN_SESSIONS`](/docs/admin/deployment/configuration#ARCHESTRA_AUTO_ROUTING_MIN_SESSIONS). |
| **No valid plan** | No plan published yet, or active plan is stale because tier models or prices changed. |
| **Scorer error, timeout, or open circuit** | The decision model fails, exceeds [`ARCHESTRA_AUTO_ROUTING_SCORER_TIMEOUT_MS`](/docs/admin/deployment/configuration#ARCHESTRA_AUTO_ROUTING_SCORER_TIMEOUT_MS), or trips the live circuit breaker (3 consecutive live timeouts open the circuit and skip the decision model until recovery; HTTP `429` honors `Retry-After`). |
| **No user text** | Request has no user text to score (for example Bedrock Converse payloads). |
| **Incompatible tier model** | In Chat or Archestra agents, a router with a Responses-only model in any tier runs on the normal model. |
| **Router disabled or incomplete** | Auto routing is off, a tier is unset, or the router's decision-model key is missing (by default, the organization's Jev key). |

## Long-Context Prices

Some models charge higher rates past a prompt-length threshold. On a model's settings under **Models**, set the threshold and its four long-context prices so routing plans and cost reports price long prompts accurately across all traffic on that model.

## What to Know

- Routing decisions are kept for 90 days. After that, the same session ID is scored and routed again as a new session.
- Deleting a router removes its plans and learned history; agents and chats assigned to it fall back to their own model.
- Requests covered by a subscription count toward sessions and requests, with no billed spend and no savings.
- Every routed request still runs through your existing [cost limits](/docs/llm-proxy/cost-controls) and [Guardrails](/docs/agents/guardrails).
