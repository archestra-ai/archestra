---
title: Webhook (A2A)
description: Call an agent over HTTP with the A2A protocol
order: 1
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Run an agent from your own code. Every agent has an HTTP endpoint. Send it a message, and read the reply. It speaks [A2A](https://a2a-protocol.org/) 1.0, so A2A SDKs and other agent platforms work too.

To start, open the agent's **A2A** tab. It shows the endpoint, your token, and `curl` examples for that agent.

![The A2A tab of an agent, showing its endpoint URL and the token used to call it](/docs/automated_screenshots/agents-triggers-and-channels-webhook-a2a_a2a-tab.webp)

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/v2/a2a/{agentId}` | Send messages and manage tasks (JSON-RPC) |
| `GET` | `/v2/a2a/{agentId}/.well-known/agent-card.json` | The agent's AgentCard: name, description, and capabilities |
| `GET` | `/v2/a2a/agents` | The AgentCards of every agent your token can reach |
| `GET` | `/v2/a2a/{agentId}/tasks/{taskId}/files/{fileId}` | A file a task produced, linked from its `agent-response` artifact |
| `GET` | `/v2/a2a/{agentId}/runs/{runId}/usage` | Model calls, tokens, and tool outcomes of one run. See [Reading Usage](#reading-usage) |
| `GET` | `/v2/a2a/{agentId}/contexts/{contextId}/usage` | The same for a whole conversation, with each of its runs |

Give clients the full AgentCard URL. The card lives under each agent, not at the domain root. A request to `/.well-known/agent-card.json` on the host gets a `401`, which looks like a token problem.

## Authentication

Send a bearer token in the `Authorization` header of every request. A2A takes the same tokens as the [MCP Gateway](/docs/mcp/authentication):

| Credential | Where to get it | Runs as |
| --- | --- | --- |
| Personal token | Click your name in the sidebar to open **Personal Settings** | You |
| Legacy team or organization token | Its migrated account in **Settings → Service Accounts** | The migrated service account |
| Service account API key | **Settings → Service Accounts**, then the account's API key | The account |
| OAuth access token | An [OAuth client](/docs/mcp/authentication/applications) with **A2A** enabled that lists the agent | The client, or the signed-in user |
| Identity provider JWT | Bind the agent to an [identity provider](/docs/admin/identity) | The user in the JWT |

For OAuth, request `scope=a2a` when obtaining the token. Other enabled capabilities can share the same client credentials.

Client-credentials tokens can invoke in-process agents, but cannot start or continue dedicated Agent Runtime runs. Binding the OAuth client to a service account does not remove this restriction. A service-account API key or a user authorization-code token is a different credential, subject to that account's agent, runtime and model access.

Use a service account API key for automations. Legacy team and organization tokens run as their migrated service account, with the same sandbox behavior as other service-account keys.

What to know:

- A token reaches only the agents its owner can use. See [Access Control](/docs/admin/access-control).
- LLM API keys and virtual keys do not work here.
- **`GET /v2/a2a/agents`** takes platform tokens only.

## Sending a Message

`SendMessage` runs one turn and waits for the reply:

```bash
curl -X POST "https://archestra.example.com/v2/a2a/<agentId>" \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "SendMessage",
    "params": {
      "message": {
        "role": "ROLE_USER",
        "parts": [{ "text": "Summarize yesterday'\''s open incidents." }]
      }
    }
  }'
```

The reply is the agent's message:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "message": {
      "role": "ROLE_AGENT",
      "contextId": "327a5306-c7dc-4e0c-ba2f-107da6c2548b",
      "parts": [{ "text": "Two incidents are open..." }]
    }
  }
}
```

**Some calls return a task, not a message:** an agent with a [dedicated runtime](/docs/agents/runtime), a tool call that needs approval, or a background run. A finished task holds the answer in its text artifact `agent-response`. `messageId` is optional.

## Sending Files

Add a file part next to the text to give the agent a screenshot or a PDF to work from. A part carries the file in one of two ways:

- **Inline:** `raw` holds the file as base64.
- **By link:** `url` points at the file, and Archestra downloads it. Use this for large files.

```json
"message": {
  "role": "ROLE_USER",
  "parts": [
    { "text": "What does this screenshot show, and does the invoice match it?" },
    { "raw": "iVBORw0KGgo...", "mediaType": "image/png", "filename": "screenshot.png" },
    { "url": "https://files.example.com/invoice.pdf" }
  ]
}
```

The agent's model reads the file types listed in `defaultInputModes` on its AgentCard, such as images and PDFs. A file of any other type goes to the agent's [code sandbox](/docs/agents#code-sandbox) when it has one, where its tools can open it. An agent with a [dedicated runtime](/docs/agents/runtime) gets every file in its container.

What to know:

- A link must be a public `https` URL that needs no sign-in, such as a presigned link. Archestra sends no credentials with the download.
- A message takes up to 20 files. Each one must fit [`ARCHESTRA_CHAT_ATTACHMENT_STORAGE_BYTES_LIMIT`](/docs/admin/deployment/configuration#ARCHESTRA_CHAT_ATTACHMENT_STORAGE_BYTES_LIMIT).
- Task history names an inline file but does not return its content. Send the file again when a later turn needs it.

## Receiving Files

When the agent saves a file during a task, such as a report it wrote or a chart its sandbox drew, the task's `agent-response` artifact carries it as a file part after the text:

```json
"parts": [
  { "text": "The report is ready." },
  {
    "url": "https://archestra.example.com/v2/a2a/<agentId>/tasks/<taskId>/files/<fileId>",
    "filename": "q3-report.pdf",
    "mediaType": "application/pdf"
  }
]
```

Download it with the same `Authorization: Bearer` header you used for the task:

```bash
curl -H "Authorization: Bearer $TOKEN" -o q3-report.pdf "<url>"
```

What to know:

- Only a caller who can read the task can download its files.
- The file parts arrive when the task completes. When streaming, they are in the last `artifactUpdate`, the one with `lastChunk: true`.
- Files come back on tasks only. A plain `SendMessage` that answers with a message has no file parts. Set `returnImmediately` or use `SendStreamingMessage` to get a task.
- The link works until the file is deleted or the task expires (see [`ARCHESTRA_A2A_TASK_RETENTION_DAYS`](/docs/admin/deployment/configuration#ARCHESTRA_A2A_TASK_RETENTION_DAYS)).

## Continuing a Conversation

Copy `contextId` from the first reply into the next message. The agent sees the earlier turns:

```json
"message": {
  "role": "ROLE_USER",
  "contextId": "327a5306-c7dc-4e0c-ba2f-107da6c2548b",
  "parts": [{ "text": "Which one is oldest?" }]
}
```

Use only IDs that Archestra returned. Do not send `taskId` on a new turn, because a finished task takes no more messages.

## Running in the Background

Set `configuration.returnImmediately` to get a task back at once instead of waiting for the answer:

```json
"params": {
  "message": { "role": "ROLE_USER", "parts": [{ "text": "Audit every open PR." }] },
  "configuration": { "returnImmediately": true }
}
```

The result is a task in `TASK_STATE_SUBMITTED`. Poll it with `GetTask` until its state is `TASK_STATE_COMPLETED`, `TASK_STATE_FAILED`, or `TASK_STATE_CANCELED`:

```json
{ "jsonrpc": "2.0", "id": 2, "method": "GetTask", "params": { "id": "<taskId>", "historyLength": 0 } }
```

`historyLength: 0` leaves out the history. A failed task gives the reason in `status.message`. A dropped connection does not stop a task. Only `CancelTask` does.

## Streaming

`SendStreamingMessage` takes the same `params` as `SendMessage` and returns a `text/event-stream` (use `curl -N`). Send the `A2A-Version: 1.0` header to get the A2A 1.0 event shape:

```text
data: {"jsonrpc":"2.0","id":1,"result":{"task":{"id":"...","status":{"state":"TASK_STATE_SUBMITTED"}}}}
data: {"jsonrpc":"2.0","id":1,"result":{"statusUpdate":{"status":{"state":"TASK_STATE_WORKING"}}}}
data: {"jsonrpc":"2.0","id":1,"result":{"artifactUpdate":{"artifact":{"name":"agent-response","parts":[{"text":"Two "}]}}}}
data: {"jsonrpc":"2.0","id":1,"result":{"statusUpdate":{"status":{"state":"TASK_STATE_COMPLETED"}}}}
```

What to know:

- **Join the `artifactUpdate` text** to build the answer. Skip lines that do not start with `data:`, such as `: keep-alive`.
- Without the header, the stream uses the older A2A 0.3 shape. It ends with a `final: true` status update.
- If the connection drops, call `SubscribeToTask` with the task `id` to join again.

## Approving Tool Calls

When your [policy](/docs/agents/guardrails/policies) asks a person to approve an action, the result is a task in `TASK_STATE_INPUT_REQUIRED`. The pending requests are in `metadata.approvalRequests`. `openappaReview.text` is what the reviewer should read:

```json
"metadata": {
  "approvalRequests": [
    {
      "approvalId": "appr-1",
      "toolName": "archestra__execute_remedy_plan",
      "approved": false,
      "resolved": false,
      "openappaReview": {
        "offerId": "3f9a1c0d2b7e4a51",
        "text": "Approve this call? send_email to ceo@example.com",
        "expiresAt": "2026-10-13T10:00:00.000Z"
      }
    }
  ]
}
```

Answer with a `SendMessage` that names the task and carries a decision for each request:

```json
"message": {
  "role": "ROLE_USER",
  "taskId": "<taskId>",
  "contextId": "<contextId>",
  "parts": [],
  "metadata": {
    "taskOps": { "approvalDecisions": [{ "approvalId": "appr-1", "approved": true }] }
  }
}
```

The run resumes once every request has a decision. `CancelTask` on a waiting task cancels it.

What to know:

- Whoever calls with the token answers, so your code decides for the reviewer. Show the text to a person before you approve.
- An approval lets the agent continue only when the policy allows it. A decline keeps the action blocked.
- Answer within 24 hours. After that the task is canceled and the action stays blocked.

## Reading Usage

Your code can ask what a run cost: how many model calls it made, how many tokens it used, and how its tool calls ended. The answer holds counts and timestamps only. It never holds a prompt, a message, a tool argument, or a tool result.

```bash
curl -H "Authorization: Bearer $TOKEN" \
  https://<host>/v2/a2a/<agentId>/runs/<runId>/usage
```

```json
{
  "runId": "7d1f6f0e-2a53-4a43-9a0b-3a1f3e3f9a11",
  "kind": "task",
  "taskId": "7d1f6f0e-2a53-4a43-9a0b-3a1f3e3f9a11",
  "contextId": "327a5306-c7dc-4e0c-ba2f-107da6c2548b",
  "agentId": "0b0a4d6c-5f0e-4f0c-8a55-6d2f6f1f3c10",
  "invocationIds": ["c1b9d1a4-6f1c-4b37-9d0e-0c8c1f2b7a55"],
  "state": "TASK_STATE_COMPLETED",
  "startedAt": "2026-12-15T10:00:00.000Z",
  "endedAt": "2026-12-15T10:00:42.000Z",
  "asOf": "2026-12-15T10:05:00.000Z",
  "coverage": "settled",
  "usage": {
    "modelCalls": { "total": 4, "failed": 0, "failedOver": 1, "usageUnavailable": 1, "inputEstimated": 0, "direct": 3, "delegated": 1 },
    "tokens": { "input": 1850, "inputEstimated": 0, "cacheRead": 12000, "cacheWrite": 900, "cacheWrite1h": 0, "output": 640, "reasoning": null, "total": 15390 },
    "toolCalls": { "total": 5, "succeeded": 3, "failed": 1, "blocked": 1, "unknown": 0 },
    "tools": [
      { "toolName": "github__search_issues", "serverName": "github", "succeeded": 3, "failed": 1, "unknown": 0 }
    ],
    "agents": [
      { "agentId": "0b0a4d6c-...", "invocation": "direct", "parentAgentId": null, "delegationPath": ["0b0a4d6c-..."], "modelCalls": 3, "tokens": { "input": 1500, "output": 600, "total": 14900 } },
      { "agentId": "5e2c9a77-...", "invocation": "delegated", "parentAgentId": "0b0a4d6c-...", "delegationPath": ["0b0a4d6c-...", "5e2c9a77-..."], "modelCalls": 1, "tokens": { "input": 350, "output": 40, "total": 490 } }
    ],
    "firstRecordAt": "2026-12-15T10:00:01.000Z",
    "lastRecordAt": "2026-12-15T10:00:41.000Z"
  }
}
```

The example shortens the IDs and the `tokens` of each agent. `GET /v2/a2a/{agentId}/contexts/{contextId}/usage` returns `usage` for the whole conversation and a `runs` list, newest first, where each entry has the shape above.

### Runs, tasks, and messages

A run is one piece of work that usage is reported for.

- **A task is a run.** Its `runId` is the task ID. A task that paused for approval and resumed is still one run, and its totals cover every message sent to it. `invocationIds` lists the `messageId` of each of those messages.
- **A message without a task is a run.** A plain `SendMessage` to an agent that answers in the same request returns a message and no task. Its `runId` is the `messageId` you sent. Send your own `messageId` if you want to look the run up later.
- The `messageId` of a message that belongs to a task reads that task's run, so either ID works.

A run's totals are for that run only. They do not include earlier turns of the conversation. The conversation total is the sum of its runs, and each model call and tool call belongs to exactly one run, so nothing is counted twice.

### Subagents

When an agent hands work to a [subagent](/docs/agents/subagents) that runs in the same process, the subagent's model calls and tool calls are part of the run that delegated. They are in the totals once. `modelCalls.delegated` says how many of the model calls were the subagents', and `agents` breaks model calls down by agent, with the agent that delegated in `parentAgentId`.

Work that starts a run of its own is not included: a run in a dedicated runtime started with [`start_agent_run`](/docs/reference/archestra-mcp-server#start_agent_run), or a call to an [external agent](/docs/agents/subagents/external). Read a dedicated-runtime run by its own task ID.

### Counting rules

- **Model calls** are counted per attempt. A request that a [model pool](/docs/llm-proxy/model-pools) retried on another member counts once for each member tried. `failedOver` counts the attempts that were retried, and `failed` counts requests whose final answer was an error.
- **`tokens.input` is uncached input only.** Cache reads and cache writes are in `cacheRead` and `cacheWrite`, and never in `input`. `cacheWrite1h` is the part of `cacheWrite` with a one-hour lifetime. `total` is `input + cacheRead + cacheWrite + output`.
- **`tokens.reasoning` is `null`**, which means unavailable, not zero. Reasoning tokens are part of `output`, and Archestra does not store them separately.
- **Estimated and unavailable are different.** When a provider reports no input count, Archestra estimates it: `tokens.inputEstimated` is that part of `input`, and `modelCalls.inputEstimated` is how many calls it came from. A call with no token counts at all, such as a refused attempt, is in `modelCalls.usageUnavailable` and adds nothing to `tokens`.
- **Tool calls** have one outcome each. `succeeded` and `failed` are calls that ran. `blocked` are calls a [guardrail](/docs/agents/guardrails/policies) refused before they ran. `unknown` are calls recorded without an outcome. `tools` lists the calls that ran, by tool. Blocked calls are counted but not named.

The numbers come from Archestra's stored request and tool call records, not from traces, so trace sampling does not change them. They are also kept when [log content](/docs/admin/deployment/configuration) is set to metadata only.

### Freshness

`asOf` is when the totals were read. `coverage` says whether they can still change:

- `settled`: the run has ended. A task is settled in `TASK_STATE_COMPLETED`, `TASK_STATE_FAILED`, `TASK_STATE_CANCELED`, or `TASK_STATE_REJECTED`. A message run is settled once the conversation holds the agent's reply.
- `partial`: the run may still be working, or is waiting for input, so the totals can grow.

A conversation is `settled` only when all of its runs are.

What to know:

- **You read your own runs only.** A run belongs to the caller that started its conversation, exactly as with `GetTask`. Any other token gets `404`, the same answer as for a run that does not exist. Reading usage needs no log permission and gives none.
- A conversation lists its 200 most recent runs. With more, `runsTruncated` is `true` and the total covers the listed runs.
- Built-in Archestra tools that an in-process agent runs, such as the call that delegates to a subagent, are not in the tool call records and are not counted. Tools from MCP servers are.
- A tool call that the MCP Gateway refused when it was run, for example a tool the agent does not have, is recorded as `failed`.
- A run in a dedicated runtime that another agent started also counts the one tool call that started it.
- Records of an agent that was deleted are no longer counted.

## Other Methods

| Method | Params | What it does |
| --- | --- | --- |
| `ListTasks` | `contextId`, `status`, `pageSize`, `pageToken` (all optional) | Your tasks for this agent, newest first |
| `CancelTask` | `id` | Stops a task |
| `SubscribeToTask` | `id` | Rejoins a running task's event stream |
| `CreateTaskPushNotificationConfig` | `taskId`, `pushNotificationConfig.url` | POSTs each status change of the task to your `https` URL |

Push URLs must be public `https` addresses. A delivery can arrive twice, so your receiver must handle repeats. Manage push configs with `GetTaskPushNotificationConfig`, `ListTaskPushNotificationConfigs`, and `DeleteTaskPushNotificationConfig`.

## SDKs

The A2A SDKs work with `/v2/a2a`: [a2a-python](https://github.com/a2aproject/a2a-python) and the 1.x [a2a-js](https://github.com/a2aproject/a2a-js) for TypeScript. Point the client at the agent's AgentCard URL and pass the token as a bearer header. To let an Archestra agent call another A2A agent, see [External Agents](/docs/agents/subagents/external).

## Plain JSON Payloads

`POST /v1/a2a/{agentId}` also accepts any JSON body that is not a JSON-RPC envelope, from a tool such as Zapier, for example. Archestra sends the body to the agent as text, as the user message. Each call starts a new conversation.

## Troubleshooting

Errors come back with HTTP status `200` and a JSON-RPC `error` object. Only the `GET` endpoints use HTTP status codes: `401` for a missing or invalid token, and `404` from the file and usage endpoints for something that does not exist or is not yours.

| Error | Cause |
| --- | --- |
| `-32600` Authorization header required | No `Authorization: Bearer` header |
| `-32602` Failed to resolve actor from token | The token is invalid or cannot reach this agent |
| `-32601` Method not found | A method name from another A2A version, such as `message/send` |
| `-32600` Invalid Request | The params do not match the schema. `data` names the field, for example a `role` that is not `ROLE_USER` |
| `-32602` Invalid file part | A file is empty, too large, or its `url` could not be downloaded. The message names the file and the reason |
| `-32602` Context not found | A `contextId` that Archestra did not create, or that belongs to someone else |
| `-32004` the task is in a terminal state | A message sent to a finished task. Send `contextId` without `taskId` |
| `-32004` OAuth applications cannot use Agent Runtime | A client-credentials token targets a dedicated-runtime agent. Use an in-process agent or a permitted service-account API key or user credential. |
| `-32009` Unsupported A2A-Version | An `A2A-Version` header other than `0.3` or `1.0` |
| `-32603` Internal error | The run failed, for example at the LLM provider. `data.reason` has the provider's message |
