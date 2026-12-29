# Agent Runtime Image Contract

This reference is for custom image authors. For maintained image targets and build commands, see the [image README](README.md).

## Image Requirements

| Requirement | Contract |
| --- | --- |
| Shell | `/bin/sh` must exist. Archestra uses it for the bootstrap and configured command. |
| Workspace files | `python3` must be on `PATH` for reading, writing and transferring workspace files. Archestra sends the helper program with each request, so the image needs no copy of it. Images without `python3` run normally; only file access is refused, with a message that says so. |
| Live terminal | `tmux` must be on `PATH`. The process runs in one tmux session so the run can accept terminal input and a user can attach from the Runs tab. |
| Input attention | Set the tmux user option `@archestra_attention` to `1` when the client needs input. Set `@archestra_attention_label` to a short reason, such as `Permission needed`. Clear both options when work resumes. |
| Command | Set **Command** and **Arguments** to the executable and arguments for the Agent client. |
| Initialization | An optional `archestra-agent-init` executable is called immediately before the Agent command. Use it for runtime-only setup such as Git credential configuration. |
| Machine description | Optional. `ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT` already says which files persist and which ports the user can forward. Describe what your image installs, and where to work, in your client's instructions. The maintained launchers append `/etc/archestra/agent-environment.md` for this. |
| Output | Write progress and the final result to stdout or stderr. Archestra streams and retains that output as the run log. Do not print credentials. |
| Completion | Exit `0` only after the turn is complete. Any non-zero exit marks the run failed. The workspace supervisor does not replay an interrupted turn after Pod replacement. |
| Memory limits | Optional. Give the agent's shell commands the highest OOM score, 1000, and leave the client at the container's own. A process with score 1000 is one of the agent's commands. On a node that kills one process at a container's memory limit, the kernel then kills the command, and the client sees it fail instead of being killed. The maintained launchers do this with `archestra-command-oom-score.sh`; see the [image README](README.md#memory-limits). |
| Storage | `/home/node` and `/var/run/archestra` are persisted on a workspace PVC. Privileged runtimes also persist `/var/lib/docker` there. Other container paths are ephemeral. Export final deliverables before the workspace's retention deadline. |

The initial task is supplied in `ARCHESTRA_AGENT_RUNTIME_TASK`. When `ARCHESTRA_AGENT_RUNTIME_CONTINUE=1` and the mode is `interactive`, an absent or empty task means reopen the saved conversation without submitting a prompt. The Agent system prompt is supplied in `ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT`. A custom client decides how to combine them. It should read `ARCHESTRA_AGENT_RUNTIME_MODE`: `interactive` means expose its input loop and remain available for follow-ups, while `one_shot` means finish the supplied task and exit. Images that support only unattended work can ignore interactive mode, but they will not provide a useful Chat terminal.

### Background work in maintained images

One delegated assignment may span several model turns. A turn ending to wait for background results does not mean that assignment is complete. The maintained TUI supervisor can publish the assignment result while retaining the native client for later interaction, so a live process alone does not establish that reporting is still active.

Claude Code supplies both `background_tasks` and `session_crons` from its Stop hook. Every registered entry holds the assignment, without a task-type allowlist. Its adapter also tracks native background launches through result delivery: a finished shell or agent can leave the running inventory before its notification reaches the main agent. This delivery state is scoped to the current assignment and reset at wrapper startup. Completion requires a fresh main-agent Stop with no pending work. Missing or invalid inventory fails the assignment explicitly. Waiting suppresses idle-input attention; permission requests remain visible. Cancellation, API failure and the workspace hard deadline still end the run. A quiet recurring monitor must be deleted when no longer needed. Unregistered detached processes are outside this contract. Interactive sessions retain their existing lifecycle. Other harnesses still need verified native adapters before adopting this policy.

## Failure Reasons

Custom images can publish a user-facing failure before exiting non-zero. Write a versioned JSON envelope to `${ARCHESTRA_AGENT_RUNTIME_TURN_PREFIX}.failure`. The supervisor supplies this turn-specific prefix before initialization and client startup.

```sh
failure="${ARCHESTRA_AGENT_RUNTIME_TURN_PREFIX}.failure"
jq -n \
  --arg code "my_agent.input_missing" \
  --arg message "Select an input file and retry." \
  '{version:1,code:$code,message:$message}' > "$failure.tmp"
mv "$failure.tmp" "$failure"
exit 1
```

Use an atomic rename to publish the complete file. The image owns the code and message. Codes need no platform registration. The backend validates the envelope, appends the runtime exit status, and propagates the message through task results, notifications, and run details. Run details also expose the code as `failure.code` = `image.<code>`, with `failure.retriable` set to `false` unless a maintained image's code names a transient problem.

Version `1` accepts exactly these fields:

| Field | Contract |
| --- | --- |
| `version` | The number `1`. |
| `code` | An image-defined identifier of 1–128 ASCII letters, digits, dots, underscores, or hyphens. |
| `message` | Non-empty plain text, at most 2,000 characters after trimming. Newlines and tabs are allowed; other ASCII control characters are rejected. |

The entire UTF-8 file must not exceed 4,096 bytes. Missing files, malformed JSON, unsupported versions, and invalid fields retain the exit-status-only fallback. A failure envelope never overrides a successful exit. Older platforms ignore this optional file.

Treat `message` as public task output. Image authors must remove credentials and private details before publishing it. Prefer safe messages constructed from structured client errors; never copy raw stderr or provider response bodies. Schema validation cannot detect secrets in otherwise valid text.

The built-in Archestra image reports configuration, startup, and session failures. The maintained Claude Code wrapper publishes its own messages from `StopFailure` events. Delegated API failures end the run. Interactive sessions remain open and request attention. The OpenCode, OpenClaw, Grok Build, and Kimi Code wrappers also publish safe messages for terminal one-shot errors. OpenCode context compaction remains recoverable. Shared initialization reports proxy connectivity failures, GitHub setup failures, and GitHub credentials that GitHub rejects. Codex, Hermes, OpenCode, OpenClaw, Grok Build, and Kimi Code publish protocol configuration errors through the same envelope. Native errors without an adapter retain exit-status-only reporting.

The Codex wrapper reads terminal `task_complete.error` events from the main session's structured rollout. Failed delegated turns publish the upstream message after credential redaction and settle as failed. Interactive sessions request attention. Earlier resumed turns, subagent errors, and transient retries cannot fail the current turn. Rebuild maintained Codex images and advance derived-image pins to receive this behavior.

Runtime-owned startup and process failures also publish envelopes. Their messages distinguish credential projection timeouts, interrupted turns after Pod replacement, and processes that exit without reporting a result. Interrupted turns are never replayed automatically.

## Skills

Agent skills are exposed as MCP tools through `ARCHESTRA_MCP_GATEWAY_URL`, authenticated with `ARCHESTRA_MCP_GATEWAY_TOKEN`. A custom client must support MCP `tools/list` and `tools/call`, expose the returned tools to its model, and return tool results to the model. No separate Archestra SDK or skill installation is required.

Pass `ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT` to the model. It includes a bounded preview of accessible skill names and descriptions. The gateway also adds this preview to the `list_skills` tool description. Treat previews as discovery hints; call `list_skills` for the complete current catalog.

Use the gateway's advertised tool names: `list_skills` discovers the Agent's effective catalog; `load_skill` loads instructions or a bundled file by `name` and optional `path`. Names carry the deployment's tool prefix. When the gateway uses tool search, discover these tools there first. The Agent's skill policy, environment, and caller permissions apply to every request.

Bundled text files are returned as text. A `<skill_file encoding="base64">` contains bytes to decode before saving. Preserve resource paths relative to the skill root and provide the runtimes and dependencies its scripts require. Files are not automatically installed in native client skill directories. `/skills` mounts mentioned by sandbox-enabled tools belong to the separate Code Sandbox, not this container.

## MCP Startup

In the default TUI mode, the maintained images wait for their native client's gateway catalog before submitting a delegated task. A failed connection, catalog request, or discovery timeout fails the run instead of starting it with only local tools. Claude Code checks its own TUI's registered gateway tools before submitting the prompt. Grok Build waits for its session's own record of the gateway connection, which includes the listed tool count. Kimi Code connects only once the task is sent, so its prompt hook holds the task until its gateway bridge's record of the answer to Kimi's own catalog request shows the catalog loaded. Custom clients must also complete gateway discovery before assembling their first model request; checking tool assignments or making a separate preflight connection does not establish that the client's tool catalog is ready.

The real-client tests in `docker_images/agent/tests/mcp-startup.py` run during image builds. They hold discovery behind a barrier, execute all three OpenAPPA recovery tools, resume a saved conversation, and check discovery errors and timeouts. The MCP and model endpoints are synthetic; the pinned clients, wrappers, tmux sessions, and tool execution paths are real.

Copilot CLI exposes its native TUI unchanged in interactive runs and uses prompt-mode JSON events for delegated work. The pod workspace is pre-trusted and local tools use `--allow-all`; hooks, IDE auto-connect, and in-pod updates are disabled. Interactive steering uses tmux input; delegated terminal and pipe steering apply between prompts. Its inference relay requires a nonempty gateway catalog, and the native path additionally verifies the gateway tool names and attested descriptions in the actual inference payload. Discovery fails after thirty seconds. `tests/copilot.py` exercises native terminal input/rendering, recovery tools, idle resume, and failed discovery with the real pinned executable. Both modes preserve native sessions and export readable transcripts; native background work is outside this wrapper's completion contract.

## Readable Transcript

The maintained Archestra Agent, Claude Code, Codex, OpenCode, Hermes, OpenClaw, Grok Build, Kimi Code, and GitHub Copilot CLI images export their native message and tool history as a readable transcript. A custom image can provide the same completed-run experience by writing `$ARCHESTRA_AGENT_RUNTIME_DIR/readable-transcript.json` (normally `/var/run/archestra/readable-transcript.json`) before its process exits.

The file must be a JSON object using version 1 of this contract:

```json
{
  "version": 1,
  "provider": "custom-agent",
  "entries": [
    {
      "type": "message",
      "role": "user",
      "text": "Inspect the application configuration.",
      "timestamp": "2026-09-07T10:00:00Z"
    },
    {
      "type": "message",
      "role": "assistant",
      "text": "I will read the configuration file."
    },
    {
      "type": "tool_call",
      "name": "read_file",
      "input": "{\"path\":\"config.json\"}",
      "toolCallId": "call-1"
    },
    {
      "type": "tool_result",
      "text": "{\"enabled\":true}",
      "toolCallId": "call-1",
      "isError": false
    }
  ]
}
```

`provider` is a non-empty identifier for the client that produced the file. `entries` preserves chronological order and accepts these entry types:

- `message` requires `role` (`user` or `assistant`) and `text`.
- `tool_call` requires `name`. `input` is an optional string; serialize
structured arguments as JSON. `toolCallId` is optional but recommended.
- `tool_result` requires `text`. Use the matching `toolCallId` when available
and set `isError` to `true` for failed calls.
- Every entry may include an ISO 8601 `timestamp`.

Write to a temporary file in the runtime directory and rename it into place so Archestra never reads a partial document. Invalid files and files larger than 16 MiB are ignored; the retained terminal replay remains available. The normalized artifact should contain only user-visible messages and tool activity, not credentials, private reasoning, or raw provider events.

## Input Files

Files attached to initial runs or API/A2A follow-ups are staged before the Agent command starts. Each turn uses its own subdirectory under `ARCHESTRA_AGENT_RUNTIME_ATTACHMENTS_DIR`. Earlier attachments remain intact. The task text lists the absolute path of every attached file, and `ARCHESTRA_AGENT_RUNTIME_ATTACHMENTS_MANIFEST` points to a JSON array containing each file's original name, absolute path, media type, and size. Filenames are reduced to safe path segments and collisions are renamed.

The files are task inputs, not shell keystrokes and not model-provider attachments. The Agent reads them from disk with its normal file or shell tools. Kubernetes holds the Agent entrypoint until every file and the manifest have been written. If the control plane restarts during staging, reconciliation finishes the same durable inputs before releasing the command.

For **Turn boundary** steering, read newline-delimited messages from the FIFO at `ARCHESTRA_AGENT_RUNTIME_STEER_FIFO` and consume them only between model turns. For **Terminal input**, Archestra sends keystrokes to the tmux session; the process must expose an interactive input loop. A custom client that supports neither mode can still run one-shot tasks, but cannot accept useful follow-up instructions.

## Runtime Environment

Archestra supplies the applicable variables below when launching a run. You do not need to set them manually for the maintained runtime images. For Claude Code with Bedrock or Vertex AI, configure the platform provider and select a supported Claude model. Archestra handles the runtime connection and authentication automatically.

| Variable | Purpose |
| --- | --- |
| `ARCHESTRA_AGENT_RUNTIME_AGENT_ID`, `ARCHESTRA_AGENT_RUNTIME_AGENT_NAME` | Durable Agent identity. |
| `ARCHESTRA_AGENT_RUNTIME_RUN_ID` | The run's ID, the same on every turn. The run page is `/chat/runs/<id>`, and the run tools take it as `run_id`. |
| `ARCHESTRA_AGENT_RUNTIME_RUN_URL` | The run's page in Archestra, the same on every turn. |
| `ARCHESTRA_AGENT_RUNTIME_TASK_ID` | This turn's ID. The first turn's equals the run's ID. |
| `ARCHESTRA_AGENT_RUNTIME_DIR` | Runtime-owned control and artifact directory. Defaults to `/var/run/archestra`. |
| `ARCHESTRA_AGENT_RUNTIME_CREDENTIALS_FILE` | Managed JSON credential bundle, reread before authenticating. Each entry has `value` and Unix-millisecond `expiresAt`; the bundle is scoped by `taskId`. |
| `ARCHESTRA_AGENT_RUNTIME_MODE` | `interactive` for a Chat-owned live terminal; `one_shot` for unattended delegation that must exit when complete. |
| `ARCHESTRA_AGENT_RUNTIME_WORKSPACE_ID`, `ARCHESTRA_AGENT_RUNTIME_CONTINUE` | Stable workspace identity and `1` when restoring a saved client session for a follow-up. |
| `ARCHESTRA_AGENT_RUNTIME_TASK`, `ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT` | Initial task and Agent instructions. |
| `ARCHESTRA_AGENT_RUNTIME_ATTACHMENTS_DIR` | Parent directory containing each turn's attached files. |
| `ARCHESTRA_AGENT_RUNTIME_ATTACHMENTS_MANIFEST` | JSON manifest containing each input file's name, path, media type, and size. |
| `ARCHESTRA_AGENT_RUNTIME_MODEL` | Provider-qualified model ID for generic clients. |
| `ARCHESTRA_AGENT_RUNTIME_NATIVE_STATE_DIR` | Optional image-wrapper override for isolated Codex, Hermes, OpenClaw, Grok Build, or Kimi Code conversation state. Control files and terminal recording remain in the runtime directory. |
| `ARCHESTRA_AGENT_RUNTIME_NATIVE_MODEL` | Provider-native model slug for clients that configure their provider separately. |
| `ARCHESTRA_AGENT_RUNTIME_MODEL_CONTEXT_LENGTH`, `ARCHESTRA_AGENT_RUNTIME_MODEL_OUTPUT_LENGTH` | Known context and output limits for native client configuration. |
| `ARCHESTRA_LLM_PROXY_URL`, `ARCHESTRA_LLM_PROXY_PROTOCOL` | Agent-scoped inference endpoint and its `openai_responses`, `openai_chat`, or `anthropic` protocol. |
| `ARCHESTRA_VIRTUAL_KEY` | Run-scoped virtual key. Provider-backed runs use it as the provider credential at the proxy. Claude Code subscription runs use it as a personal passthrough identity header alongside their own OAuth bearer token. |
| `ANTHROPIC_BEDROCK_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, `AWS_REGION` | Configure native Bedrock transport for Claude Code using a Bedrock model. |
| `AWS_BEARER_TOKEN_BEDROCK` | The run’s virtual key for the Bedrock proxy. AWS credentials remain server-side. |
| `OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL` | Native client aliases for the Agent-scoped proxy. |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` | Native client aliases for the virtual key on the standard provider path. These are omitted on a Claude subscription run (`ARCHESTRA_AGENT_RUNTIME_CLAUDE_AUTH=subscription`), which gets `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_CUSTOM_HEADERS` instead. |
| `ARCHESTRA_MCP_GATEWAY_URL`, `ARCHESTRA_MCP_GATEWAY_TOKEN` | Agent-scoped MCP endpoint and the initiating user's bearer token. |
| `ARCHESTRA_AGENT_RUNTIME_STEER_FIFO` | Turn-boundary steering channel. |
| `ARCHESTRA_AGENT_RUNTIME_IDLE_TIMEOUT_SECONDS` | How long a completed turn may wait for follow-up work before the run exits. |
| `ARCHESTRA_AGENT_RUNTIME_OPENAPPA` | `1` when Guardrails v2 (OpenAPPA) governed the deployment at launch. A client must then declare every tool inline: OpenAPPA refuses a session that hides tools behind a provider-side tool search or a code-mode program. The Codex image turns off tool search, code mode, and hosted web search. |
| `ARCHESTRA_AGENT_RUNTIME_BINDING` | Platform-signed, turn-scoped workspace credential. Send it only to the injected proxy and gateway. Do not print, store in artifacts, or forward it to providers or tool servers. |

On Kubernetes, the run's Archestra credentials never enter the agent container. `ARCHESTRA_VIRTUAL_KEY`, its provider-native aliases, `ARCHESTRA_MCP_GATEWAY_TOKEN`, and `ARCHESTRA_AGENT_RUNTIME_BINDING` hold placeholders that change every turn. The proxy and gateway URLs point at the `runtime-egress` sidecar on `127.0.0.1` in the same Pod, which puts the real values back before it forwards a request to the platform. Use the variables as they are: send requests under the URLs you were given, with each credential alone in its header: the virtual key in `Authorization` (optionally `Bearer `), `x-api-key`, or `X-Archestra-Virtual-Key`; the MCP gateway token in `Authorization`; the runtime binding in `X-Archestra-Runtime-Binding`. The sidecar refuses a request with a placeholder in any other header, the virtual key anywhere but the LLM proxy, and the gateway token anywhere but the MCP gateway. A credential in a request body, or a request sent anywhere else, carries only the placeholder. Protocol upgrades such as WebSockets are not forwarded.

Credentials the Agent declares for its own tools are real values in the environment, unless the credential has allowed hosts: GitHub App, GitHub user and GitLab credentials always do, and an administrator can add hosts to any other. Those also hold a placeholder that changes every turn, so a tool must read it from the environment each turn rather than store it. For a turn that holds one, `HTTPS_PROXY` and `https_proxy` are `http://127.0.0.1:39392`, the sidecar's HTTPS proxy, `NO_PROXY` keeps the run's own entries plus loopback, minus any entry that covers a credential's host, and `NODE_USE_ENV_PROXY=1` makes Node use them; other turns keep the run's own proxy variables. The sidecar decrypts only requests to a host a credential allows, and puts the credential in place of its placeholder in `Authorization` (after any scheme, or inside Basic), `x-api-key`, `api-key`, `x-goog-api-key` or `PRIVATE-TOKEN`; every other connection is passed through unread. The bootstrap writes `/var/run/archestra-egress/ca/bundle.pem` from the image's roots, the run's CA files and the Pod's own authority, and points `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO` and `NODE_EXTRA_CA_CERTS` at it, before each turn and in interactive shells. A run's own `HTTPS_PROXY` must be an `http://` proxy; the sidecar connects through it, trusting the public roots plus the CA certificates in the platform's `NODE_EXTRA_CA_CERTS`.

A variable bound to an SSH key credential holds the public key, never the private one. For a turn that holds one, `SSH_AUTH_SOCK` is the sidecar's SSH agent, which signs only SSH sign-ins. To choose between several keys, write the variable to a file and pass that to `ssh -i` with `-o IdentitiesOnly=yes`.

Send these headers on every LLM proxy and MCP gateway request. The maintained catalog images configure them automatically.

| Header | Value | Purpose |
| --- | --- | --- |
| `X-Archestra-Run-Id` | `ARCHESTRA_AGENT_RUNTIME_TASK_ID` | Groups one turn's model interactions and tool calls in logs and traces. |
| `X-Archestra-Session-Id` | `ARCHESTRA_AGENT_RUNTIME_WORKSPACE_ID` | Groups the whole conversation, follow-ups included, in one log session. |
| `X-Appa-Session-ID` | `ARCHESTRA_AGENT_RUNTIME_WORKSPACE_ID` | Names the OpenAPPA session that holds the conversation's trust restrictions and pending calls. |
| `X-Archestra-Runtime-Binding` | `ARCHESTRA_AGENT_RUNTIME_BINDING` | Authenticates the workspace and current run independently of the virtual key. Required with Guardrails v2. |

The workspace ID stays the same for follow-ups, so a resumed conversation keeps its log session and its OpenAPPA restrictions. Send the same value in both session headers.

With Guardrails v2, the platform rejects a runtime credential that names a different workspace or turn. The launcher binds delegated runs to their authenticated parent before staging inputs or starting the client. The proxy and gateway restore that stored relationship; a client header cannot select another parent. Team and organization runs keep a workspace principal when the platform rotates their virtual keys.

Claude Code, Codex, and OpenCode children retain separate trajectories when the client supplies native child identity. Signed lineage binds nested children to the same workspace. A custom client without child identity cannot create isolated child-return boundaries by sharing the workspace header.

Human-review remedies use `ask_user` with the exact signed offer IDs. Runtime reviews appear on the run page. Only the run's user owner can approve or deny them. Native permission settings and plain-text answers do not approve an OpenAPPA offer.

The platform knows a run from its runtime credential, whatever image it runs, and treats it as unattended. With **Approvals** = **Automatic in Agent Runtime** in **Settings → Guardrails**, the platform answers the run's approval questions itself; the policy still checks every call. With the default, **Ask the person**, a run without an eligible human reviewer stays blocked.

Pending reviews and rulings expire after ten minutes. They use the platform's shared PostgreSQL-backed cache, whose state can be lost on restart. Expiry or missing state never approves an action; the runtime must request a fresh review for a live exact offer before proceeding.

Protected runtime tools accept only proxy-signed source proofs. Returned text is an admitted value for that run, not a raw transcript. Protected file downloads admit the pinned content before issuing a ticket. They refuse transformed content and files over 4 MiB. Direct owner downloads remain an authenticated human surface. A parent cannot publish another runtime's file through `post_agent_run_file` without a supported external-egress crossing.

To post a file from the workspace to the run's thread, call `post_agent_run_file` with `path`: the file's path relative to `/home/node/workspace`, or absolute under it. The platform reads it from this run's workspace, so its bytes never pass through the model. Copy a file saved elsewhere into the workspace first. Paths that leave the workspace, symlinks, directories, and files over 40 MB are refused.

A session that started while Guardrails enforcement was off, or whose parent did, gets no source proof, because Guardrails no longer check it. Its proofless calls to its own runtime tools are accepted. A governed session's proofless calls are refused, including a script that calls the gateway directly: make the call as a tool call from the run's model instead.

Session and parent IDs must be 1 to 512 bytes with no control characters. The proxy rejects a malformed value with HTTP 400; the gateway answers with JSON-RPC error `-32600`.

Guardrails failures:

| Response | Meaning | Client action |
| --- | --- | --- |
| HTTP 500, `x-should-retry: false` | The organization's guardrails policy is invalid. The message ends with a trace reference. | Do not retry. An administrator must fix the policy. |
| HTTP 503, `Retry-After: 5` | The policy runtime or its database is unavailable. | Retry after the delay. |
| HTTP 400, the message names `X-Archestra-Runtime-Binding` | A model request carried no binding header while Guardrails v2 was on. | Send the header on every request. Rebuild an image derived from a maintained image on a current tag. Then start a new run. |
| HTTP 400, `OpenAPPA runtime binding does not match this run` | The binding is malformed, expired, or issued for another workspace or turn. | Read `ARCHESTRA_AGENT_RUNTIME_BINDING` each time the client starts. Do not reuse a saved copy. |

A blocked tool call is not an HTTP error. The proxy and gateway report it inside the normal response.

Use the injected proxy and gateway endpoints for custom images. Direct connections bypass platform controls. Custom images receive a standard virtual key: send `ARCHESTRA_VIRTUAL_KEY` as the provider API key to `ARCHESTRA_LLM_PROXY_URL`. A Claude subscription run, on the maintained Claude Code image or on a custom image whose runtime declares `claudeCode.authentication: subscription`, receives a personal passthrough key instead. Claude Code sends it as `CLAUDE_CODE_OAUTH_TOKEN` in `Authorization` and again in `X-Archestra-Virtual-Key` from `ANTHROPIC_CUSTOM_HEADERS`, to `ANTHROPIC_BASE_URL`. A custom image must pass `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_BASE_URL` through unchanged, and must keep the lines `ANTHROPIC_CUSTOM_HEADERS` holds while appending the session headers and `X-Archestra-Runtime-Binding`, as `archestra-claude-code` does. The passthrough key authenticates the run's user while the bearer token authenticates to Anthropic.
