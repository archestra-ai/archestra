## Account Resolution Reference

| Layer | Scope | Can Fix |
| --- | --- | --- |
| Runtime | Every agent on the runtime (applied live on save; does not overwrite stored agent settings) | Account kind (subscription vs. provider key), shared team/org connection, model |
| Agent | Every run of one agent (requires **Can use** on the runtime when the runtime leaves accounts open) | Account kind, connection, model |
| Person | Only that user's own runs on that agent | Account kind (when allowed), connection and model (when not locked above) |

What to know:

- **Personal subscriptions supported:** Claude Code (Claude Pro/Max, plus [custom images](/docs/agents/runtime/custom-images#run-on-personal-claude-subscriptions)), Codex (ChatGPT), Grok Build (SuperGrok), and GitHub Copilot CLI (Copilot or connected enterprise plans). Kimi Code uses a Kimi Code membership key under **Model Providers**. All other runtimes run on a provider API key only.
- **Subscription usage:** shows in the logs (Kimi Code included), but does not count toward metered cost limits. Claude subscription runs default to Opus until you pick another model on the agent's page; **Claude account default** follows Claude Code's choice.
- **Codex:** runs on a company OpenAI API key do not require a ChatGPT subscription. When both options are allowed, runs default to each person's ChatGPT subscription until they switch.
- **Runtime connection rules:** only connections shared with a team or the organization can be pinned at the runtime level (never personal keys). If a pinned connection or model is deleted, runs stop until another is selected or the pin is cleared.
- **Per-person choice:** changes apply on the next turn (a running container keeps its account). Switching to a personal subscription clears the user's saved company connection and model pick for that agent. If a connection or model a user picked is deleted, their runs pause rather than silently falling back to the organization default.
- **Fallback and unattended runs:** if nothing is set at any layer, runs use the organization's default model (or ask for a compatible connection if the runtime cannot run it). Runs started without a person (service account, team, or organization) use the agent's own setting.

## Runtime Management and Permissions

<span id="choose-who-can-use-each-runtime"></span>

- **Offer and order runtimes:** with [`organizationSettings:update`](/docs/reference/permissions#organizationSettings:update), manage and reorder offered runtimes under **Settings → Agents → Runtimes**. Removing a runtime hides it for new agents without affecting existing agents.
- **Runtime defaults and updates:** saved runtime settings (limits, tiers, and custom runtime container config) apply to new agents; use **Update** under **Existing agents** to push them to older agents. Account rules apply live on save and do not require **Update**. An update is refused if new settings conflict with an agent's model or account setting.
- **Runtime access levels:** set under **General → Who can use it** on each runtime (**Can use**, **Can use and configure**, **Full access**). Running an unlisted custom image requires **Can use and configure** on every runtime. A runtime's account rule applies to everyone regardless of runtime access.
- **Image updates:** built-in catalog images follow the deployment's current version unless pinned by digest; follow-ups restart on the new image and keep files. Changing a custom image or **Privileged mode** requires a new run.
- **MCP creation:** [`create_agent`](/docs/reference/archestra-mcp-server#create_agent) accepts `runtime: { "template": "claude-code" }` or a custom `image`; [`list_llm_models`](/docs/reference/archestra-mcp-server#list_llm_models) lists available models.

<span id="clone-a-private-github-repository"></span>

## Clone a Private GitHub Repository

Save a GitHub token in [Credentials](/docs/admin/credentials) (read access to clone, write access to push), then add `GITHUB_TOKEN` as a **Secret** under **Environment** on the agent's **Agent Runtime** tab pointing to that credential (or a **Resource-specific secret**). Turn on **Required variable** to prompt in Chat when missing. If GitHub rejects the token, the run stops before the agent starts. **Accept credentials from a connected client** controls [handoff credential transfers](/docs/agents/runtime/handoff#pass-a-credential), not environment secrets.

## Running Tasks and Terminal Controls

- **Ownership:** only the person who started a run can type in its terminal. [Share the run](/docs/admin/access-control#granular-access-control) for read-only access; project members and agent administrators have read access automatically.
- **Lifecycle:** stopping a run keeps its files and history so you can resume it. **Delete saved files** frees storage while keeping history; **Delete** removes both permanently. Idle runs pause and stop shell processes/dev servers while keeping files; reaching maximum duration removes files.
- **Terminal:** switch between **Select text** and **Type**. Ctrl+C in **Type** mode prompts for confirmation and is recorded in the audit log. Follow-ups arrive between turns by default; set **Steering** to **Terminal input** to type them into the terminal instead. Port-forwarding commands are under **Open full view → More run actions → View connection details**.
- **Scripts, CI, and A2A:** start runs with [`start_agent_run`](/docs/reference/archestra-mcp-server#start_agent_run), poll [`get_agent_run`](/docs/reference/archestra-mcp-server#get_agent_run), and continue with [`steer_agent_run`](/docs/reference/archestra-mcp-server#steer_agent_run). Client-credentials OAuth apps cannot use Agent Runtime; use a permitted service-account API key or user credential.

<span id="run-controls"></span>

## Limits

Configure under **Limits** on the agent's **Agent Runtime** tab (blank fields inherit [deployment defaults](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_DEFAULT_TTL_HOURS)):

| Setting | What It Does |
| --- | --- |
| **Idle timeout** | Pauses the run when idle after finishing a task. |
| **Maximum duration** | Hard stop including idle time; deletes workspace files. |
| **Metered LLM budget** | Blocks metered model calls once spend reaches this cap (subscriptions excluded). |
| **Default tier** | Container size from [runtime tiers](/docs/agents/runtime/setup#runtime-tiers). |
| **Scaleup tier** | Largest tier a run may request; **Disable autoscaling** disables scale-up. |

[`start_agent_run`](/docs/reference/archestra-mcp-server#start_agent_run) and [`POST /api/agents/{id}/runs`](/docs/reference/api/agents#tag/agents/POST/api/agents/{id}/runs) accept stricter `limits` or a tier by name or minimum compute (`min_cpu`, `min_memory_gib`, never smaller workspace than the default tier). Inside containers, `ARCHESTRA_AGENT_RUNTIME_TIERS` lists allowed tiers. When a requested tier has no warm pod ready, Archestra may serve from the next larger allowed tier with at least as much workspace.

<span id="environments-and-network-egress"></span>

## Network Access and Guardrails

- **Network egress:** set on the agent's [environment](/docs/admin/environments#network-egress-policies) or [per agent](/docs/admin/environments#give-one-agent-its-own-policy). Continued runs pick up policy changes.
- **Guardrails:** delegated runs inherit parent restrictions; turning Guardrails on does not retroactively govern already-started sessions. Set **Human approval** under **Break the glass** in **Settings → Guardrails** to **Waive in unattended sessions** to auto-approve unattended reviews (records a yell, which by default turns Guardrails off for the session). Protected file downloads check pinned bytes before issuing a download command.

## Read Why a Run Failed

Failed runs carry a stable `failure.code` and `failure.retriable` boolean (`failure` is `null` when succeeded or uncoded). Under [Guardrails](/docs/agents/guardrails), [`get_agent_run`](/docs/reference/archestra-mcp-server#get_agent_run) withholds the message text but returns the code; [`GET /api/agent-runs/:taskId`](/docs/reference/api/agents#tag/agents/GET/api/agent-runs/{taskId}) includes `failure.message`.

| Code | Retry | What Happened |
| --- | --- | --- |
| `launch.kubernetes_unavailable` | Yes | Kubernetes API was overloaded or unavailable. |
| `launch.kubernetes_rejected` | No | Kubernetes refused the run's objects. |
| `launch.controller_missing` | No | Cluster has no Agent Sandbox controller. |
| `launch.misconfigured` | No | Agent settings or caller credentials prevent start. |
| `launch.capacity_timeout` | Yes | Pod did not start or resume in time. |
| `launch.credentials_timeout` | Yes | Run credentials did not reach the pod in time. |
| `launch.guardrails_unavailable` | Yes | Transient Guardrails binding failure. |
| `pod.evicted` | Yes | Kubernetes evicted or preempted the pod. |
| `pod.oom_killed` | No | Hit tier memory limit (`OOMKilled`). |
| `pod.workspace_full` | No | Filled workspace volume (check [tier workspace size](/docs/agents/runtime/setup#runtime-tiers) or [`ARCHESTRA_AGENT_RUNTIME_WORKSPACE_STORAGE_SIZE`](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_WORKSPACE_STORAGE_SIZE); exit code 77 means read-only/failing volume). |
| `pod.image_pull` | No | Container image could not be pulled. |
| `pod.failed` | No | Pod failed for another reason. |
| `turn.interrupted` | Yes | Pod replaced mid-turn (turn not repeated). |
| `turn.recording_failed` | Yes | Terminal recording stopped. |
| `turn.process_exited` | No | Agent exited without reporting a result. |
| `turn.exit_status` | No | Agent exited with an error and no reason. |
| `budget.exceeded` | No | Hit **Metered LLM budget**. |
| `run.settings_changed` | No | Image or host access changed; start a new run. |
| `run.resume_refused` | No | Saved workspace cannot accept this turn. |
| `run.workspace_busy` | Yes | Another turn claimed the workspace first. |
| `run.workspace_missing` | No | Workspace deleted during execution. |
| `run.deadline_exceeded` | No | Workspace reached its retention deadline. |
| `run.unknown` | No | Unclassified failure. |
| `image.<code>` | Depends | Image-reported code (rate limits, outages, proxy/tool startup are retriable on maintained images). |

## Troubleshooting

- **Run does not start:** see [Setup troubleshooting](/docs/agents/runtime/setup#troubleshooting).
- **Pod failures:** open **Failed details** for pod name, failure reason, and exit code.
- **Guardrails model errors:** `400` means content Guardrails cannot store (rewind or start a new session) or missing `X-Archestra-Runtime-Binding` (send [run headers](/docs/agents/runtime/custom-images#send-the-run-headers) or rebuild on a current maintained image); `409` means the session cannot continue; `500` with `x-should-retry: false` means an invalid policy or deployment setting; `503` is transient and retried automatically.
- **Logs and metrics:** filter **Logs** by run ID; see [Agent Runtime Health](/docs/admin/observability/metrics/agent-runtime) for metrics.
