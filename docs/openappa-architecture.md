# Archestra and OpenAPPA

OpenAPPA evaluates tool calls and tool results at the LLM proxy. The proxy identifies sessions from client metadata or an explicit `X-Appa-Session-ID`. External client sessions scope to the authenticated credential (`user:<id>`, `app:<id>`, or `virtual-key:<id>`) so callers cannot guess another user's session. Two MCP tools manage policy remedies: `archestra__get_remedy_plans` and `archestra__execute_remedy_plan`.

Internal loopback requests share unscoped session IDs under the platform trust boundary. Chat requests require an authenticated owner; external requests require platform credentials. Requests without a session ID fall back to `<caller-id>@<agent-id>`, coupling their histories and turn approvals.

This guide covers Archestra's integration rather than OpenAPPA policy syntax. The native addon pins the OpenAPPA revision in [`Cargo.toml`](../platform/archestra-rs/openappa-rs/Cargo.toml). Examples use the default `archestra__` tool prefix; client labels and branding can change it on the wire.

Protocol jump links: [call rewriting](#tool-calls-and-results), [remedy execution](#remedies), [user questions](#ask_user-and-native-elicitation), [session and child markers](#protected-session-markers), and [yell reporting](#yell-and-diagnostic-tools).

```mermaid
flowchart LR
  Client[Chat or external client] <--> Proxy[LLM proxy and APPA plugin]
  Proxy <--> Provider[Model provider]
  Client <--> Gateway[MCP gateway and tool executors]
  Proxy <--> Host[TypeScript OpenAPPA service]
  Gateway --> Host
  Host <--> Native[NAPI addon and pinned Rust runtime]
  Native <--> Ledger[(PostgreSQL events and receipts)]
  Admin[Policy tools and admin API] --> Composer[Policy and battery composition]
  Composer <--> PolicyDB[(Policy revisions and effective policy)]
  Host --> PolicyDB
  Native --> Bridge[Authenticated loopback helper bridge]
  Bridge --> Sandbox[Isolated helper sandbox]
```

The proxy, connected clients, and user are trusted. Model output and external tool content are untrusted. Adapters derive execution identity from client metadata and server state, never from model-written arguments or text.

## Startup configuration

OpenAPPA is available on every deployment. The deployment-wide mode lives in PostgreSQL (`guardrails_deployment.mode`: `off`, `observe`, or `enforce`; default `off`) and is read per request, so changes take effect immediately across replicas without a restart.

Policy editing and Git sync remain available while enforcement is off. Without enforcement, the proxy and MCP gateway apply no policy guardrails, though undeclared-tool refusal still runs.

| Boundary | Off | Observe / Enforce |
| --- | --- | --- |
| Incoming tool results | Passed through | APPA admission and saved output |
| Outgoing calls | Undeclared-tool check | Undeclared-tool check, then APPA decision (Observe logs violations without blocking except explicitly `blocked` tools) |
| Denied call | Undeclared-tool refusal | Notice call carrying APPA ruling and remedies |
| Session header | Observes unenforced sessions | Stable conversation identity and trajectory |
| Runtime MCP tools | Not advertised implicitly | Notice, remedy, and peer tools advertised |
| Runtime | Unenforced-session observation | Lazy native init, call reservation, receipt commits |

The HTTP API and MCP policy tools share validation and revision checks. Edits compile locally without external calls, and the next protected call publishes the latest saved revision as the organization's active policy revision (see [Policy revisions](#policy-revisions)).

The editor accepts `[policy]`, `[aliases]`, and URL bindings in `[externals]`, and only permits battery declarations in `include`. Policy text cannot name credentials directly (`[credentials]` and root `token_env` are rejected on every save path); battery credentials are stored as bindings (`openappa_credential_bindings`) via the Batteries UI or `bind_guardrails_credential`.

Revision `0` is an unsaved starter template (`initialPolicy()` in [`guardrails-policy.ts`](../platform/backend/src/services/guardrails-policy.ts)). It includes the bundled Archestra, coding, and Claude Code batteries, maps `internal = ["archestra:members"]`, enables `context_control`, configures a wildcard annotator backed by the deployment's annotator model (`guardrails_deployment.annotator_model_id` or the organization default), and defines a `human-approval` authority (`hitl`). Explicit tool rules override the wildcard.

Saving revision `1` through MCP local publication auto-enables enforcement when the caller has `organizationSettings:update`. Direct HTTP `PUT` saves and Git imports do not auto-enable enforcement.

`ask_user` and policy authoring tools have their own advertisement paths. `yell` follows `ARCHESTRA_OPENAPPA_YELL_ENABLED` rather than the enforcement mode, while still requiring session and call correlation.

## GitHub policy sync

Configure Git sync under **Settings → Guardrails** (supports GitHub and GitLab). Users with `organizationSettings:update` choose a repository, branch/tag, and TOML path. Private repositories use an organization token or GitHub App (`credential:read`).

Saving queues an immediate pull; subsequent pulls run on schedule (every 15 minutes, hourly, or daily) or on demand, deduplicated per organization. Each pull caps file size at 1 MiB, runs the native validator, and atomically commits a new revision if bytes changed. Invalid or failed pulls leave the active policy untouched, and editing or disconnecting a source prevents in-flight pulls from publishing.

While connected, the policy editor and Batteries panel are read-only (HTTP `PUT` returns `409`). MCP policy updates open a pull request instead of saving directly, and merged changes take effect on the next sync. Disconnecting keeps the active policy and re-enables local editing.

Pulled files that declare credentials directly or would hand a stored binding to an uploaded battery are refused. Bundled batteries receive matching bindings automatically.

## Batteries

A battery packages OpenAPPA rules for one tool provider: canonical tool paths (e.g. `mcp/github/get_file_contents`), optional helper scripts, and required `APPA_PROVIDER_*` credentials. The native addon exposes bundled batteries from the pinned OpenAPPA commit and validates uploaded packages. The Archestra adapter translates wire tool names to canonical names and back ([`adapter.rs`](../platform/archestra-rs/openappa-rs/src/adapter.rs)).

### Declarations

Organization policy text owns battery declarations:
- `include`: bundled (`batteries/<name>/appa.toml`) or uploaded (`batteries/<name>@sha256-<64 hex>/appa.toml`) packages.
- `[aliases.mcp]`: maps battery namespaces to catalog tool prefixes.
- `[aliases.host]`: maps a client battery's host namespace onto this host's built-ins (e.g. `claude-code = ["archestra"]`).
- `[aliases.tool]`: binds canonical `tool/<namespace>/<tool>` rules to client tool and argument spellings; composition expands them in place so evaluation uses the wire name.

Resolution is exact: bundled names always resolve to bundled packages, uploads cannot shadow them, and a battery name may appear once. `openappa_battery_installs` is a derived read model updated by recomposition. Removing an `include` removes the battery; removing an alias moves it to `server_missing`.

Battery management APIs rewrite policy text (`guardrailsPolicy:update`; credential changes require `credential:update`). Connecting an MCP catalog does not activate its battery automatically. Catalog batteries with missing credentials, missing servers, or naming conflicts compose as empty stubs; organization-wide annotator batteries still compose, and helper calls with missing credentials fail closed.

### Statuses

Each derived battery row has one status, evaluated in order:
- `unavailable`: unresolved entry or duplicate include.
- `missing_credentials`: unbound variable or missing organization credential connection (personal connections do not qualify).
- `naming_conflict`: catalog prefix contains `__` (the adapter splits at the last `__`) or collides with another catalog.
- `server_missing`: namespace has no alias target or target names no catalog.
- `unrouted`: organization-wide battery has no rules routing to its annotators.
- `active`: ready to compose (enforcement still depends on deployment mode).

Composition errors mark rows as `refused` and keep serving the last accepted effective policy (`accepted ?? previousContent ?? root.content`). A battery can cover multiple catalogs sharing one status; the oldest install row owns the helper URL.

### Composition

The runtime evaluates the composed *effective policy*, not raw root text. The composer merges the root revision, battery declarations, and catalog prefixes into one composed document per organization with an input fingerprint.

Recomposition runs on policy saves, Git imports, battery/package/credential/catalog changes, tool syncs, and an hourly cron. Before dispatch, the backend compares stored and current root revisions and recomposes if needed; concurrent runs coalesce (returning `503` after three contention retries).

```mermaid
flowchart TD
  Root[Latest root revision] --> Plan[Resolve declarations and composition inputs]
  Packages[Bundled or hashed uploaded packages] --> Plan
  Catalog[Catalog tool prefixes and aliases] --> Plan
  Credentials[Credential bindings and availability] --> Plan
  Plan --> Native[Native hosted-policy composition and validation]
  Native --> Effective[(Effective policy and fingerprint)]
  Native --> Status[(Derived battery statuses)]
  Effective --> Dispatch[Dispatch prepares the effective policy it read]
  Dispatch --> Publish[(Organization's deployment line: publish when the bytes changed)]
  Publish --> Conversations[Every open conversation decides its next call at the head]
```

### Policy revisions

Each organization has one deployment line in `openappa_deployments` and published revisions in `openappa_policy_revisions` ([`deployments.rs`](../platform/archestra-rs/openappa-rs/src/deployments.rs)). Every open conversation decides its next call under the current head.

- **Publish & pin.** The first protected call after a save publishes the effective policy if its bytes differ from the head. Dispatches run pinned to that head; if another pod publishes concurrently, the stale dispatch fails with `policy_moved` and the backend retries up to three times within two seconds before returning a retryable `503` ([`policy-moved.ts`](../platform/backend/src/openappa/policy-moved.ts)).
- **Pending offers & running calls.** A publish retires all pending remedy offers and approvals so the agent re-proposes under the new revision. In-flight tool calls finish and their results enter under the intersection of the call's release terms and the new head.
- **Legacy conversations.** Conversations opened under an earlier pinned-snapshot model return a non-retryable `409` (`legacy_family`) prompting the user to start a new conversation.

#### Rolling out and rolling back

Publishing a policy while mixed-version pods run can make an older pod's decision a regression for a conversation. Pause policy edits and Git sync pulls during a release roll, run the pre-upgrade migration job, roll web and worker pods, then resume edits. Rolling back is safe while edits stay paused; conversations already decided under a newer revision require the newer release.

#### Known limits

- Changing the trust chain in a new revision causes file tools to refuse calls in workspaces opened under the previous chain.
- A publish does not wait for running tool calls or in-flight human approvals; pending approvals are retired and must be re-proposed.
- Nothing in Archestra enforces the rollout edit-freeze automatically.

### Helpers

Helper scripts run in an isolated sandbox container, never on the backend host. The composer rewrites `command` externals to authenticated loopback URLs (`POST /api/openappa/helpers/<installId>/<externalName>` with `APPA_ARCHESTRA_BRIDGE_TOKEN`). Policies and batteries cannot reference `APPA_ARCHESTRA_*` tokens.

The bridge rejects non-loopback requests and invalid tokens, mounts battery files read-only under `/skills/<battery>`, injects credentials as sandbox secrets, and exchanges JSON over stdin/stdout ([`helper-bridge.ts`](../platform/backend/src/openappa/helper-bridge.ts)). Execution has a 4-second timeout (4.5-second total deadline) and concurrency cap of `max(1, floor(sandbox maxConcurrent / 2))`. Any non-200 response fails closed.

The bundled Archestra audience battery runs in-process without sandbox overhead, resolving `members`, `team/<team>`, and `user/<user>` directly against PostgreSQL.

### Packages and persistence

Uploaded packages are content-addressed (`(organization, content_hash)` is unique and insert-only), capped at 64 files, and manifest names must match package names. Packages with credentials or externals require `credential:update`. Packages in active use cannot be deleted (`409`).

## Tool calls and results

The proxy sees conversation context and provider call IDs, while the MCP gateway receives a later `tools/call` with independent authentication. Rewrites attach the metadata needed to correlate these requests without trusting the model to reconstruct it.

```mermaid
flowchart LR
  subgraph ModelWire[Provider-facing conversation]
    Proposal[Original tool call]
    History[Original call plus admitted result or ruling]
  end
  subgraph Proxy[Archestra LLM proxy]
    Prepare[Resolve identity and normalize arguments]
    Check[Invocation checks then APPA finalizer]
    Encode[Attach notice or control envelope]
    Restore[Verify carriers and restore history]
  end
  subgraph ClientWire[Client and MCP gateway]
    Execute[Execute released business or platform tool]
    Control[Check current trajectory and call identity]
  end
  Runtime[Embedded OpenAPPA]
  Proposal --> Prepare --> Check
  Check <--> Runtime
  Check --> Encode --> Execute
  Execute --> Control --> Runtime
  Execute --> Restore --> History
```

The `Control` path handles platform recovery tools; allowed business tools run through their normal executor. Policy denials normally become executable notice calls, whereas operational failures do not.

### Tool identity and release order

Client tool names do not prove gateway identity. During `tools/list`, the gateway appends an organization-bound attestation marker (`[[gwa1.<payload>.<mac>]]`) to tool descriptions. The proxy verifies this marker before mapping client names to gateway tools and demotes unverified lookalikes (Internal Chat trusts its own tool list; label-based compatibility fallback applies only when no attestation is present).

Outgoing calls run through dispatch rewrites, `onPrepareToolCalls`, undeclared-tool validation, and the APPA finalizer. Finalizers cannot introduce unvalidated calls. If partial processing fails, the proxy cancels already-admitted calls.

Sources: [`gateway-tool-names.ts`](../platform/backend/src/routes/proxy/utils/gateway-tool-names.ts), [`tool-attestation.ts`](../platform/backend/src/archestra-mcp-server/tool-attestation.ts), [`registry.ts`](../platform/backend/src/proxy/plugins/registry.ts).

### Denial and notice round trip

```mermaid
sequenceDiagram
  participant C as Client tool loop
  participant P as LLM proxy plugin
  participant A as Native runtime
  participant L as Model provider
  participant G as MCP gateway
  C->>P: Conversation, declared tools, previous results
  P->>A: SessionStart and ToolResult processing
  A-->>P: Admitted or replacement results
  P->>L: Cleaned provider request
  L-->>P: Proposed business call
  P->>P: Normalize target and run invocation checks
  P->>A: ToolCall with call ID and arguments
  alt Allowed
    A-->>P: allow_call
    P-->>C: Executable business call
    C->>G: Execute through the normal tool path
    G-->>C: Business result
    C->>P: Result on the next model request
    P->>A: Admit ToolResult for the released call
  else Denied with recovery available
    A-->>P: deny_call, feedback, offer IDs
    P-->>C: get_remedy_plans in the denied slot
    C->>G: Execute notice with ruling and host fields
    G-->>C: Return ruling text without executing the blocked tool
    C->>P: Notice call and result in history
    P->>P: Restore original call from notice metadata
    P->>L: Original business call paired with policy ruling
  end
```

A denied call is replaced in-slot with `get_remedy_plans`, preserving the logical call ID and client namespace:

| Field | Purpose |
| --- | --- |
| `tool`, `arguments` | Blocked target spelling and original arguments. |
| `ruling` | Plain-text runtime feedback, including offered remedy plans. |
| `notice` | `{v: 1, call_id, namespace?, custom?}` — metadata to restore the original call on the next turn. |

```json
{
  "id": "call_send",
  "name": "archestra__get_remedy_plans",
  "arguments": {
    "tool": "mail__send",
    "arguments": {"to": "reader@example.net", "body": "report"},
    "ruling": "<runtime feedback and offered plans>",
    "notice": {"v": 1, "call_id": "call_send"}
  }
}
```

`get_remedy_plans` echoes `ruling` directly without querying the runtime. On the next turn, the proxy restores the original call paired with the ruling text locally (surviving restarts and replica changes), while the native runtime independently checks result admission against released calls and withholds unreleased call IDs.

If the client has not declared the notice tool, the proxy refuses the call (or, once per session when a client declares a server-wait tool during MCP startup, redirects to that wait call) and cancels sibling calls. A missing notice tool never authorizes releasing a denied call.

For `run_tool` wrappers, OpenAPPA evaluates the underlying target tool and arguments so policy rules match what actually runs.

Sources: [`notice.ts`](../platform/backend/src/openappa/notice.ts), [`request.ts`](../platform/backend/src/openappa/request.ts), [`plugin.ts`](../platform/backend/src/proxy/plugins/appa-plugin-archestra/plugin.ts), [`service.ts`](../platform/backend/src/openappa/service.ts).

### Streaming boundary

Stream adapters hold tool calls until stream completion (omitting `sseData`), while parent text streams normally. Child runs and marked client-compaction requests buffer responses up to 10 MiB (`413` on overflow).

On unbuffered streams, mixed text/tool chunks in some adapters (`gemini.ts`, `minimax.ts`, `openai.ts`, and certain Responses terminal frames) can release calls before policy validation; see [`llm-proxy-handler.ts`](../platform/backend/src/routes/proxy/llm-proxy-handler.ts).

Provider-hosted tools (such as server-side web search) execute inside the provider before Archestra sees the response; the proxy can withhold or modify their outputs, but cannot prevent execution.

### What reaches the provider

Provider cleanup strips all host carriers before forwarding upstream, even when enforcement is bypassed. On supported wire formats, it restores notices, control calls, and gateway questions, strips proxy-only fields (`notice`, `execution`, `trajectory`, `peer_proof`, and any legacy signed/routing fields) and session/child/compaction markers, and restores original provider call IDs. Catch-all routes (`/v1/messages/count_tokens`, etc.) apply the same cleanup.

A call is rewritten only when gateway identity resolves it to a platform tool or its host record names that call; lookalike names are left untouched. Cleanup recognition never authorizes execution or result admission.

Model-facing remedy text states that the organization policy (and the user when approval is required) makes decisions; quoted model text never constitutes a human ruling.

## Remedies

The public remedy tool is `archestra__execute_remedy_plan` (mapped natively to `appa/execute_remedy_plan`). The gateway advertises only model-authored fields (`offer_id`, optional `plan`, `label`, `return_schema`) with open schemas so clients accept the host-stamped envelope validated by the handler.

### Execution envelope

After the model proposes a remedy call, the proxy attaches `trajectory` and `execution` fields:

| Execution field | Checked by |
| --- | --- |
| `trajectory.v`, `trajectory.session_id`, optional `parent_id` | Version `1` and the proxy's resolved trajectory. Combined with gateway auth organization as the expected acting run. |
| `execution.v`, `execution.kind` | Version `1` and kind `appa_remedy`. |
| `execution.call_id` | Correlates this remedy invocation (not the blocked business call). |
| `execution.tool_name`, optional `namespace` | Client-facing spelling/namespace for history restoration (display context, not authority). |
| `execution.original_arguments` | JSON string of semantic remedy arguments; parsed value must deep-equal submitted semantic arguments. |

```json
{
  "offer_id": "offer-1",
  "plan": "<name from the ruling>",
  "trajectory": {"v": 1, "session_id": "<current scoped session>"},
  "execution": {
    "v": 1,
    "kind": "appa_remedy",
    "call_id": "call_remedy",
    "tool_name": "archestra__execute_remedy_plan",
    "original_arguments": "{\"offer_id\":\"offer-1\",\"plan\":\"<name from the ruling>\"}"
  }
}
```

The gateway validates the frame and deep-equality of semantic arguments; native execution uses `offer_id` and structured options, so a model-authored `plan` string grants no authority. Reusing a logical call ID with altered arguments fails. Before forwarding history, the proxy strips the execution frame and restores `original_arguments`.

### Review Outcomes

A `review_required` result has not applied a remedy. The gateway retains a per-call status record (`review_required`, `review_unanswered`, `review_cancelled`, `review_unavailable`, or `review_invalid`) for 30 days separately from the 10-minute live review/ruling cache, so history remains readable after expiry or consumption without reopening approval.

The proxy always stamps `trajectory` from the adapter's current resolved session (overwriting any model-written value). The gateway trusts its authenticated organization plus this trajectory and defers to the event log for whether the offer still stands. Missing trajectory metadata fails closed before any pending approval is consumed.

Interactive approval runs through the client's native question tool or gateway `ask_user` elicitation. The proxy replaces model-written prompt text with the staged server review, binds one-use answers to exact offers, and isolates parent and child sessions (a parent approval never authorizes a child offer). Denying or cancelling a review blocks only that offer.

### Child contracts and completion

A child `SessionStart` can inject contract instructions before child inference (including tool-free child requests); unsupported delivery wires or empty instructions fail closed. When a client provides a dedicated native handback tool (such as Claude's `SubagentHandback`), that tool is the completion boundary rather than intermediate text stops. Incomplete or failed buffered child generations release no unadmitted model text because `ChildEnd` never ran.

Split-pane teammates report their own conversation ID plus parent metadata; child binding still requires verified delegation markers and recorded allowed spawns. Child receipts inside tool results belong to the callee and are stripped without adopting their lineage.

### Execute, review, and retry

```mermaid
sequenceDiagram
  participant M as Model via proxy
  participant C as Client
  participant G as MCP gateway
  participant H as Shared review cache
  participant R as Native runtime and ledger
  M->>C: execute_remedy_plan with current trajectory and execution frame
  C->>G: tools/call, authenticated independently
  G->>G: Check trajectory, organization, frame, and semantic arguments
  G->>R: Load retained review for the acting session and offer
  alt Reviewed action cannot run
    G->>R: Execute with precheck_refusal, no user ruling
    R-->>G: Refusal, offer remains unspent
  else No review needed or a ruling is already available
    G->>H: Consume any cached ruling
    G->>R: executeRemedyByOffer with expected acting trajectory
    R-->>G: Recorded result
  else External client needs review
    G->>H: Stage exact review and remedy arguments, TTL 10 minutes
    G-->>C: review_required
    C-->>M: Tool result in next model request
    Note over M,H: Native question or ask_user records the user ruling
    M->>C: Retry the reviewed remedy call
    C->>G: tools/call
    G->>H: Atomically consume ruling
    G->>R: executeRemedyByOffer with approve or deny
    R-->>G: Recorded result
  end
  G-->>C: Remedy result
  C-->>M: Result for the next model turn
  Note over M,R: Retry the business call only if authorized, or use admitted output
```

Before asking the user, the gateway checks whether the reviewed tool can actually execute; a precheck refusal leaves the offer unspent. Human review cannot override RBAC or make an unavailable tool executable.

External clients return `review_required` and retry after elicitation, while Chat elicits inline within the gateway call—two transports for the same offer. A successful remedy does not replay the blocked business call automatically; the model must issue the authorized retry or use the admitted output.

Sources: [`openappa.ts`](../platform/backend/src/archestra-mcp-server/openappa.ts), [`current-trajectory.ts`](../platform/backend/src/openappa/current-trajectory.ts), [`service.ts`](../platform/backend/src/openappa/service.ts), [`native bindings`](../platform/archestra-rs/openappa-rs/index.d.ts).

## ask_user and native elicitation

`ask_user` is a multiple-choice tool (`question`, `header`, `options`, `allowMultiple`, optional `remedy_offer_ids`). For staged security reviews, the proxy replaces model-written routing with the current `trajectory`, replaces model-generated copy with the stored review text, sets the header to `Approval`, and restricts choices to single-select `Approve` / `Deny`.

### Client mapping

When the client adapter and declaration permit it, the proxy rewrites gateway `ask_user` to the client's native question tool; otherwise the gateway tool runs directly. Recognition checks the paired tool call's verified identity and namespace.

| Client | Native tool | Mapping and fallback |
| --- | --- | --- |
| Claude Code | `AskUserQuestion` | Maps to `questions[]` with `multiSelect`. |
| Codex | `request_user_input` | Requires explicit capability header `x-archestra-native-question: request_user_input` (declaration alone is insufficient); single-select only, otherwise falls back to gateway `ask_user`. |
| OpenCode | `question` | Maps to `questions[]` with `multiple`. |
| Archestra Chat | Gateway `ask_user` / chat elicitation | Native platform choice form. |
| Other MCP clients | Gateway `ask_user` | Uses MCP `elicitation/create`. Missing or declined UI support is never approval. |

### Native question round trip

```mermaid
sequenceDiagram
  participant M as Model
  participant P as Proxy plugin and adapter
  participant C as Native client UI
  participant H as PostgreSQL-backed review cache
  participant G as Remedy gateway handler
  M->>P: ask_user naming the pending offer
  P->>H: Load exact stored review
  P->>P: Convert arguments to the declared native question tool
  P->>H: Store one-use question record and offer IDs, TTL 10 minutes
  P-->>C: Native question with random aq2 wire ID
  C->>C: Show Approve / Deny to the user
  C->>P: Question result carrying the same ID
  P->>P: Check paired question identity, namespace, and unique result ID
  P->>H: Atomically claim question once and record parsed ruling
  P->>M: Admit question result and add continuation guidance
  M->>P: Proposed follow-up calls
  P->>H: Confirm exactly one approval and retained remedy arguments
  P->>P: Replace follow-up with the exact reviewed remedy call
  P-->>C: execute_remedy_plan with current trajectory
  C->>G: Execute control call
  G->>H: Atomically consume ruling before native execution
```

Governed approval questions receive random `<toolu|call|aq>_aq2_<nonce>` wire IDs backed by a 10-minute one-use cache record keyed by organization, caller, session, parent, and offer. Answers are claimed atomically (`DELETE ... RETURNING`); errors, cancellations, or ambiguous replies produce no approval, and conflicting cached rulings resolve in order deny > no-decision > approve.

On the gateway path, `context.elicitation.elicit` presents the form in Chat or over MCP elicitation. Headless plain-text fallbacks are never treated as security approval.

Sources: [`chat.ts`](../platform/backend/src/archestra-mcp-server/chat.ts), [`hitl-review.ts`](../platform/backend/src/openappa/hitl-review.ts), [`plugin.ts`](../platform/backend/src/proxy/plugins/appa-plugin-archestra/plugin.ts), [`native-question-ruling.ts`](../platform/backend/src/proxy/plugins/appa-plugin-archestra/adapters/native-question-ruling.ts).

## Identity, child lineage, and peer messages

Client recognition, session extraction, and child attribution are separate steps. Adapters identify client tools and native metadata; the proxy populates internal session headers (never forwarded upstream) and scopes external sessions to the authenticated caller.

```mermaid
flowchart TD
  Request[Authenticated proxy request] --> Explicit{Explicit APPA session header?}
  Explicit -->|Yes| Header[Use explicit session identity]
  Explicit -->|No| Adapter[Match Claude Code, Codex, OpenCode, or Chat]
  Adapter --> Native[Extract native conversation metadata]
  Native --> Fallback[Use generic wire fallback if needed]
  Header --> Fill[Fill missing internal APPA session and parent headers]
  Fallback --> Fill
  Fill --> Scope[Scope external identity to authenticated caller]
  Scope --> Child{Checked native child evidence?}
  Child -->|Yes| Bind[Verify marker or receipt and bind parent plus child]
  Child -->|No| Fork[Resolve eligible receipt or stamp lineage]
  Bind --> Start[Native session_start]
  Fork --> Start
```

Adapters match in precedence order: Pi, Claude Desktop, Claude Code, Codex, Kilo Code, OpenCode, then Chat. Explicit `X-Appa-Session-ID` and `X-Appa-Parent-ID` override native extraction, though verified child bindings reject contradictory claims.

| Client | Match Rule | Session Source | Notes |
| --- | --- | --- | --- |
| Claude Desktop | `anthropic_claude_desktop` agent ID, `claude-desktop` UA, or `cowork` / `claude-desktop` billing entrypoint | `x-claude-code-session-id` or `metadata.user_id` | Shares Claude Code runtime, subagent spawns, relays, and `AskUserQuestion`. Background probes/titles pass through. |
| Claude Code | `claude-code` / `claude-cli` UA or native session header | `x-claude-code-session-id` or `metadata.user_id` | Stable across resume and compaction. `Agent`/`Task` spawn children; skills stay in the caller's trajectory. |
| Codex | UA/originator, `x-codex-turn-metadata`, or `client_metadata` | Reconciled `thread_id` / session IDs (`400` on conflict) | `forked_from_thread_id` alone does not establish a child. |
| OpenCode | UA/originator or `x-opencode-session` | Reconciled session headers (refused on conflict) | Differing `x-session-id` can identify parent; still requires child-binding checks. |
| Archestra Chat | Trusted internal chat source | Conversation ID | Enforces user ownership. |
| Other | Explicit APPA headers or generic wire metadata | Explicit header, then wire fallback | Unrecognized clients follow `unsupported_client_action` (default `bypass`). |

Client matching selects syntax, not authority. After auth, the handler attaches a server-bound `AppaTrustedContext` (via symbol) that headers cannot forge. Custom adapters implement `AppaClientAdapter` in [`types.ts`](../platform/backend/src/proxy/plugins/appa-plugin-archestra/types.ts).

### Client constraints

Notice restoration runs on Anthropic Messages (including Bedrock InvokeModel), OpenAI Responses, OpenAI Chat Completions, and Bedrock Converse; turn accounting runs on Anthropic Messages, OpenAI Responses, and OpenAI Chat Completions. Other protocols still evaluate calls and results, leaving notices in history.

When the Model Router translates a Responses or Chat Completions request to Gemini, Bedrock Converse, or Cohere, OpenAPPA inspects and strips carriers from the client's original wire before translation so session binding, subagent checks, and turn accounting still work. If a child return outside a tool result fails verification after translation and cannot be rewritten in place, the request is refused.

Deferred tools (`tool_search`), `local_shell`, computer-use tools, and conflicting APPA declarations fail validation immediately.

Sources: [`session-identity.ts`](../platform/backend/src/proxy/plugins/appa-plugin-archestra/session-identity.ts), [`llm-proxy-handler.ts`](../platform/backend/src/routes/proxy/llm-proxy-handler.ts), [`client adapters`](../platform/backend/src/proxy/plugins/appa-plugin-archestra/adapters/), [`service.ts`](../platform/backend/src/openappa/service.ts).

### Protected session markers

Display text, signed lineage proofs, and database records carry different authority:

| Carrier | Injection point | What the receiver checks |
| --- | --- | --- |
| `[[gwa1.<payload>.<mac>]]` | Gateway tool description | Organization-bound gateway/tool provenance. Stripped before provider routing. |
| `protected session ABC-DEFG` | Eligible external model text | Random stored receipt code resolved against caller-owned sessions in PostgreSQL. |
| `appat1<payload><tag>` | External tool-call IDs | Signed original provider ID, organization, caller, and session; restored before upstream forwarding. |
| `appa2.<payload>.<mac>` in `[appa] delegated trajectory ...` | Prompt of an admitted native spawn | Organization, caller, parent trajectory, native spawner, spawn call ID, and prompt digest. |
| `started subagent ABC-DEFG` + `[appa] child trajectory appact2-<payload>.<mac>.` | Child response receipt block | Signed child lineage and optional native/workspace bindings. The short display code alone carries no authority. |
| `finished subagent ABC-DEFG` | Admitted child return | Display marker only; attribution uses retained `ChildEnd` records and admitted bytes. |
| `appac1-<base64url>` | Responses compaction `encrypted_content` | Wraps `[1, original_ciphertext, proof]` without decrypting the provider blob. |
| `<toolu\|call\|aq>_aq2_<nonce>` | Governed native question call ID | Random ID paired with a one-use server cache record. |
| `peer_proof` | Peer list/read arguments | Signed session, action, call ID, and read target. Stripped before provider routing. |

Receipts are stripped from incoming requests before logging or forwarding, and validated against the authenticated caller so forged text cannot access another caller's session.

Sources: [`session-token.ts`](../platform/backend/src/openappa/session-token.ts), [`trajectory-stamp.ts`](../platform/backend/src/openappa/trajectory-stamp.ts), [`child-trajectory-receipt.ts`](../platform/backend/src/openappa/child-trajectory-receipt.ts), [`delegation.ts`](../platform/backend/src/openappa/delegation.ts), [`compaction-carrier.ts`](../platform/backend/src/openappa/compaction-carrier.ts), [`wire.ts`](../platform/backend/src/openappa/wire.ts).

### Checked subagent start and return

```mermaid
sequenceDiagram
  participant P as Parent client
  participant PP as Proxy for parent session
  participant R as Native runtime and retained records
  participant C as Child client
  participant CP as Proxy for child session
  P->>PP: Model-proposed native spawn
  PP->>R: Evaluate spawn and require spawn_binding
  R-->>PP: Allowed checked spawn
  PP-->>P: Spawn arguments with signed appa2 prompt marker
  P->>C: Start native subagent
  C->>CP: Native metadata and injected prompt
  CP->>CP: Verify delegation and resolve child identity
  CP->>R: SessionStart with scoped parent_id
  R-->>CP: Child start accepted
  CP-->>C: Responses carry full child trajectory receipt
  C->>CP: Child terminal model response
  CP->>CP: Buffer output and verify return correlation
  CP->>R: ChildEnd with spawn ID and proposed output
  alt Native canonical return requires echo
    R-->>CP: child_return with canonical value
    CP->>R: ChildEnd echo of canonical value
    R-->>CP: ack
  else Direct admission or block
    R-->>CP: ack or block
  end
  CP-->>C: Admitted value and display marker, or blocking text
  C-->>P: Completion through native client transport
  P->>PP: Completion in parent history
  PP->>R: loadChildReturns for this parent
  PP->>PP: Match admitted bytes, child, and spawn call
  PP->>R: Approve matching spawn result
  PP-->>P: Continue using only verified completion content
```

The proxy appends a signed delegation marker only after admitting a native spawn call. Child IDs stay scoped under their parent; launch acknowledgments signal startup only, never an admitted result.

When the parent continues, the plugin matches extracted completion bytes against `loadChildReturns` (narrowed by spawn and child IDs; identical text from multiple children is ambiguous) and rebuilds the provider request using only verified bytes.

Unverifiable child returns (missing, ambiguous, incompatible, unparseable, or exceeding lookup bounds) are withheld in place with a single fixed notice instead of failing the request with `409`, and a withheld spawn result closes that spawn as failed. The reason is logged only, so replaying history stays deterministic. An unmonitored spawn with no recorded host boundary crossing may be skipped based on host records.

Direct tool access to raw child transcript files (such as Claude Code's `tasks/*.output` and `subagents/agent-*.jsonl`) is blocked so unapproved intermediate output cannot bypass handback.

Sources: [`adapters/trajectory.ts`](../platform/backend/src/proxy/plugins/appa-plugin-archestra/adapters/trajectory.ts), [`child-return.ts`](../platform/backend/src/openappa/child-return.ts), [`plugin.ts`](../platform/backend/src/proxy/plugins/appa-plugin-archestra/plugin.ts), [`service.ts`](../platform/backend/src/openappa/service.ts).

### Resume, fork, and compaction

Native child sessions use `parent_id`; new conversations carrying verified history from one lineage declare `fork_of`. The host never infers checked children from generic fork metadata.

```mermaid
sequenceDiagram
  participant C as Client with replayed history
  participant P as LLM proxy
  participant D as Session store
  participant R as Native runtime
  C->>P: New native session ID plus old receipts or stamped calls
  P->>P: Strip carriers and verify caller-scoped evidence
  P->>D: Resolve started source sessions and fork ancestry
  alt One source lineage, eligible for automatic tracing
    D-->>P: Deepest verified history source
    P->>R: SessionStart with fork_of
    R-->>P: Recorded fork or replayed start
  else Unrelated sources or incompatible existing session
    P-->>C: 400 or 409, do not combine histories
  end
```

Automatic fork tracing runs on supported external wire formats with native session IDs and verified evidence (disabled for explicit APPA headers, Chat, bypass setups, or native spawns). All source sessions must share one lineage; separate trajectories cannot merge. Inherited tool-result lookups search up to 32 ancestry steps before the fork watermark; child returns stay bound to their initiating parent.

Resume and compaction preserve the native conversation ID; signed child receipts and compaction carriers preserve bindings when client metadata is stripped.

Sources: [`lineage.ts`](../platform/backend/src/openappa/lineage.ts), [`llm-proxy-handler.ts`](../platform/backend/src/routes/proxy/llm-proxy-handler.ts), [`lib.rs`](../platform/archestra-rs/openappa-rs/src/lib.rs).

### Peer transport

Native relay tools (such as Claude Code `SendMessage` or Grok `send_subagent_message`) route through proxy relay handlers into the native peer store. Incoming messages are validated against recorded sender, recipient, and digest evidence within the same family; unenforced peers cannot access governed messages.

```text
native relay call -> proxy admission -> native peer store
                                          |
recipient <- held-message metadata <- list_peer_messages
    |
    +-> read_peer_message + proxy peer_proof
             -> gateway verification -> native read admission -> recorded body or refusal
```

`list_peer_messages` returns message IDs and expirations without bodies. `read_peer_message` requires a proxy-attached signed `peer_proof` binding session, action, call ID, and `message_id`. Peer reads apply the message's stored restrictions (never user approval) and bypass the family pending-receipt guard while still enforcing message admission.

Sources: [`peer-claims.ts`](../platform/backend/src/openappa/peer-claims.ts), [`openappa.ts`](../platform/backend/src/archestra-mcp-server/openappa.ts), [`peer.rs`](../platform/archestra-rs/openappa-rs/src/peer.rs).

## Yell and diagnostic tools

`yell` lets agents report problematic policy blocks without modifying policies, granting permissions, or consuming offers. Public parameters are `message` and `with_trajectory`; the host injects session and operation IDs.

```mermaid
sequenceDiagram
  participant C as Client
  participant P as LLM proxy
  participant G as MCP gateway
  participant H as Shared cache and report store
  participant R as Native reporter
  participant L as One-use loopback receiver
  participant U as Upstream reporting service
  P->>H: Remember allowed yell session and call ID for 10 minutes
  P-->>C: Released yell call
  C->>G: yell with unchanged message and with_trajectory
  G->>H: Consume remembered routing, or use bound Chat context
  G->>H: Record local report metadata
  G->>L: Open temporary loopback receiver with random capability URL
  G->>R: Yell event with session, operation ID, and receiver
  R->>L: Signed gzip archive
  L->>H: Store archive bytes
  alt Analytics forwarding enabled
    L->>U: Forward same bytes and x-appa-signature
    U-->>L: Delivery result
  else Local reporting only
    L-->>R: Local receipt
  end
  G-->>C: Saved report or failure
  G->>L: Close listener
```

For external clients, the proxy caches `(organization, message, with_trajectory)` routing for 10 minutes and the gateway consumes it once; Chat uses its bound conversation context. The native reporter posts a signed gzip archive to a temporary one-use loopback listener, which stores it locally and forwards upstream only when `ARCHESTRA_OPENAPPA_YELL_FORWARDING_ENABLED=true` (encrypted-chat and automatic client-failure reports never forward).

Reading and resolving reports via MCP or HTTP uses `guardrailsLog:read` (own sessions) and `guardrailsLog:admin` (all organization sessions). Report contents remain untrusted diagnostic data.

Sources: [`yell-session.ts`](../platform/backend/src/openappa/yell-session.ts), [`service.ts`](../platform/backend/src/openappa/service.ts), [`yell-receiver.ts`](../platform/backend/src/openappa/yell-receiver.ts), [`client-failure-report.ts`](../platform/backend/src/openappa/client-failure-report.ts), [`openappa-yells.routes.ts`](../platform/backend/src/routes/openappa-yells/openappa-yells.routes.ts).

### Related tool surface

| Tools | Host responsibility |
| --- | --- |
| `get_remedy_plans`, `execute_remedy_plan` | Deliver notices and execute verified recovery requests when enforcement is active. |
| `list_peer_messages`, `read_peer_message` | Actor-scoped inbox operations with proxy execution proofs. |
| `ask_user` | General user questions and staged security review prompts. |
| `yell`, `list_openappa_yells`, `get_openappa_yell`, `resolve_openappa_yell` | Submit, inspect, and resolve diagnostic reports (`guardrailsLog:read` / `admin`). |
| `list_openappa_consults` | List recorded external consults for a session (`guardrailsLog:read` / `admin`). |
| `get_guardrails_policy`, `validate_guardrails_policy`, `preview_guardrails_policy_change`, `update_guardrails_policy`, `bind_guardrails_credential` | Read, validate, preview, publish policies, and bind battery credentials. |
| `inspect_guardrails_server`, `list_guardrails_battery_fits`, `get_guardrails_policy_change_status`, `create_guardrails_repository`, `connect_guardrails_repository`, `sync_guardrails_repository` | Inspect coverage/fits and manage Git policy sync. |

Advertisement never bypasses handler RBAC checks; see [`gateway tool selection`](../platform/backend/src/routes/mcp-gateway/utils.ts) and [`MCP RBAC`](../platform/backend/src/archestra-mcp-server/rbac.ts).

### Protocol verification points

Protocol changes require testing across both unit tests (mocked native decisions) and real PostgreSQL/native ledger tests for receipt replay, streaming, compaction, child handback, and live approval prompts. Key suites live in [`src/openappa/`](../platform/backend/src/openappa/), [`src/proxy/plugins/appa-plugin-archestra/`](../platform/backend/src/proxy/plugins/appa-plugin-archestra/), and [`platform/archestra-rs/openappa-rs/`](../platform/archestra-rs/openappa-rs/).

## Agent Runtimes

The launcher issues a turn-scoped `X-Archestra-Runtime-Binding` tying the workspace, run, actor, and agent to the runtime's virtual key / auth token, restoring the stored OpenAPPA parent relationship. User runs scope to `user:<id>`; non-user runs scope to `agent-workspace:<workspace id>` so key rotation preserves trajectory. Runtime control calls require an authenticated spender bound to that workspace trajectory.

### Runtime Child Anchors

The proxy treats runtime launches as spawns and signs a short-lived `runtime_proof` (5-minute TTL) over source session, call ID, target, and arguments. The gateway verifies the proof, atomically claims the released call in the operation ledger (preventing replays), binds the child before staging inputs or starting the process, and records the launch outcome under the call ID so the proxy returns the recorded outcome rather than client-supplied text.

Runtime calls arriving without a proof (from clients not routed through the proxy) follow `unsupported_client_action`: when allowed, they can only manage parentless runtimes, never parent-bound ones.

```text
Parent -> Proxy: propose runtime launch
Proxy -> Gateway: allowed spawn + signed source proof
Gateway -> Runtime: bind child, inherit restrictions, then deliver inputs
Gateway -> Ledger: launch outcome under the call ID
Proxy -> Parent: the recorded outcome, not the client's result
Runtime -> Proxy: model calls and results under the stored child identity
Gateway -> Parent: get_agent_run returns the recorded admitted ChildReturn
```

Long-lived runtimes use `ChildReturn` (not `ChildEnd`) per turn so pending calls and later turns persist. `get_agent_run` and protected file downloads return only exact admitted values for the current turn (exports capped at 4 MiB, served from an admitted host-side copy). Receipt readers refuse histories exceeding 10,000 records or 8 MiB.

### Runtime Human Reviews

Runtime human reviews use the client's native question card in the run's terminal or MCP elicitation, accessible only to the run's creator. Native-form claims are atomic and single-use; denial, timeout, disconnection, or lack of an eligible reviewer leaves the call blocked. Native delivered/returned values are bounded to 8 MiB.

Sources: [`runtime-crossing.ts`](../platform/backend/src/services/agent-runtime/runtime-crossing.ts), [`runtime-identity.ts`](../platform/backend/src/services/agent-runtime/runtime-identity.ts), [`runtime-tool-claims.ts`](../platform/backend/src/openappa/runtime-tool-claims.ts).

## Persistence and current limits

The Rust binding stores event batches, policy files, published revisions, sessions, operations, and receipts in PostgreSQL.

Each dispatch runs in three steps: claim a pending receipt under a 30-second renewable lease (renewed every 5 seconds), run the native hook to append events, and mark the receipt complete. Concurrent requests for the same in-flight operation wait up to 45 seconds without holding a DB connection before returning a retryable `503`. Only the lease owner can complete a receipt; failed dispatches release leases cleanly so retries take over immediately.

Completed receipts replay saved decisions without re-running the engine; reusing an operation ID with altered arguments is rejected. No dispatch holds a DB connection or lock while waiting on an external consult—each read-decide-append step locks the family's `openappa_roots` row for that single transaction only (no PostgreSQL advisory locks).

The native connection pool defaults to 4 connections (cap 64, 30-second checkout/lock timeout, 60-second statement timeout; changing pool size requires a restart). Azure Responses tool traffic is refused while OpenAPPA is enabled.

OpenAPPA administration uses `guardrailsPolicy`, `guardrailsLog`, and `organizationSettings` in [`access-control.ts`](../platform/shared/access-control.ts):

| Endpoint | Role | Permission |
| --- | --- | --- |
| `GET /api/guardrails-policy` | Read current policy revision and content. | `guardrailsPolicy:read` |
| `PUT /api/guardrails-policy` | Save full policy text with expected revision. | `guardrailsPolicy:update` (+ `credential:update` if grants change) |
| `POST /api/guardrails-policy/validate` | Validate policy text without saving. | `guardrailsPolicy:update` |
| `GET /api/guardrails-deployment` | Read deployment mode and settings. | `organizationSettings:read` |
| `PUT /api/guardrails-deployment` | Update deployment mode, approvals, or unsupported client action. | `organizationSettings:update` |
| `/api/openappa/batteries/*` | Inspect and manage batteries, packages, and aliases. | `guardrailsPolicy:read` / `update` |
| `/api/openappa/github-sync/*` | Configure Git sync, inspect commits, accept held pulls. | `organizationSettings:read` / `update` (accept: `guardrailsPolicy:update`) |
| `GET /api/openappa/coverage/*` | View static tool coverage summary. | `guardrailsPolicy:read` |
| `GET /api/openappa/external-consults` | View helper consult logs. | `guardrailsLog:read` (`admin` views all users) |
| `/api/openappa/yells/*` | View, resolve, and download diagnostic reports. | `guardrailsLog:read` (`admin` views all users) |
| `GET /api/chat/conversations/:id/openappa-status` | Read chat conversation governance status. | `chat:read` |

Pending receipts recover via matching operation retries—never delete pending rows or truncate tables manually. `pnpm --dir backend db:reset-openappa` is a development-only command that wipes policy data.

## Build and deployment

The native addon builds with Archestra's platform image using the OpenAPPA commit pinned in `openappa-rs/Cargo.toml` and `archestra-rs/Cargo.lock`.

| Setting | Default | Notes |
| --- | --- | --- |
| `ARCHESTRA_LLM_PROXY_PLUGINS` | `appa` | Always includes `appa`. |
| `guardrails_deployment.mode` | `off` | Database switch (`off`, `observe`, `enforce`). Effective immediately without restart. |
| `guardrails_deployment.unsupported_client_action` | `bypass` | Action for unknown clients (`bypass` or `block`). |
| `ARCHESTRA_OPENAPPA_OFFER_SIGNING_SECRET` | Auto-derived | Signing key for lineage, delegation, and peer proofs (min 32 chars if explicit). |
| `ARCHESTRA_OPENAPPA_POSTGRES_MAX_CONNECTIONS` | `4` | Max native pool connections (cap 64). Requires restart. |
| `ARCHESTRA_OPENAPPA_YELL_ENABLED` | `true` | Enables `yell` diagnostic reporting. |
| `ARCHESTRA_OPENAPPA_YELL_FORWARDING_ENABLED` | `false` | Opt-in upstream yell forwarding, independent of analytics. |
| `ARCHESTRA_DATABASE_URL` | None | PostgreSQL connection string (`schema` param stripped on init). |
| `ARCHESTRA_CODE_RUNTIME_ENABLED` | `false` | Required for sandbox helper script execution. |

Helm manages `offer-signing-secret` in the auth Secret; rotate deliberately across all pods and restart (rotation invalidates existing signed tokens). Native PostgreSQL TLS honors libpq `sslmode` (`disable`, `prefer`, `require`, `verify-ca`, `verify-full`) and `sslrootcert`; `sslmode=no-verify` is refused.
