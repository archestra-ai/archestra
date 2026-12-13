## Remedy plans and child returns

When a tool call is blocked or a result introduces new restrictions, OpenAPPA generates structured remedy plans outlining how the agent can proceed safely:
- For blocked calls, plans can request authority review or propose argument sanitization.
- For restricted results, plans can offer output sanitization or allow the agent to accept label narrowing.
- For side-effecting tools listed in `confined_results`, plans can offer to withhold the result payload from the agent context while recording the tool's declared effects.

A withhold plan executes the tool and suppresses its result payload from the agent (including failure messages). Successful calls still record their declared effects in trajectory history, and the withheld result does not alter the trajectory label.

### Imported context

A harness can carry context from other sessions into a session's history, for example when it merges a forked conversation's transcript. That context does not cross a child return. An embedding records it with `Runtime::import_context` before it forwards the history:

| Source | Label the session takes |
|---|---|
| `ImportSource::Session { root, trajectory }` of the same deployment and principal | The source trajectory's current label. |
| `ImportSource::Floor`, or a session source OpenAPPA cannot read | The floor: the lowest trust rank and an empty audience. |

OpenAPPA records the import in the session's event log as one admitted value per source, so a replay gets the same label without reading the source logs. The import only narrows the label. OpenAPPA records each source and label pair once, also when the session's label already covers it, so a later policy revision that reorders trust ranks rebuilds the same restriction. An import releases, offers, and approves nothing, and does not change a root fork's origin.

The floor is the most restrictive label: no reader is in its audience, and every trust floor above the lowest rank blocks it. OpenAPPA uses it when it cannot read the source's label: the source's log is gone or does not replay, or the source acts for another deployment or principal, whose labels mean other things. Any label is at least as permissive as the floor, so the floor never widens what the session can send.

### Subagent Returns

This section applies to child agents spawned within a parent trajectory family (`subagent forks`). It does not apply to `root forks`, which run independent trajectory families from snapshot state and do not cross return boundaries. See Subagent forks and root forks.

Child agents can inspect sensitive data without leaking it to the parent trajectory. When `context_control = true` is configured, the integration isolates the child's context and buffers its return payload until OpenAPPA evaluates it. The parent selects a return contract before the child begins execution.

OpenAPPA offers return plans in order:
1. A direct validation plan checking the raw answer against target return limits.
2. Sanitization plans using untagged `tool_output` sanitizers.
3. A void return plan that discards the child's return payload entirely.

The parent provides `label` to define audience and trust bounds for the child's return. Passing `label = {}` binds the return to the parent's current label, preventing the child from introducing narrower restrictions. If a sanitizer is selected, the sanitized output must satisfy those bounds.

#### Declaring the return

Return declarations are executed autonomously by the agent without requiring human approval.

When a child spawn is initially blocked, OpenAPPA offers return declaration plans first. The parent executes a return plan and retries the spawn call. OpenAPPA then evaluates any remaining preconditions (such as tool permissions or attention requirements). Once all preconditions are resolved, the child trajectory begins execution. A declaration binds to exactly one spawn; releasing the spawn consumes the declaration.

Parents can also declare return bounds prospectively before issuing the spawn by invoking `execute_remedy_plan` without an `offer_id`:

```json
{ "label": {} }
```

A prospective declaration covers one spawn: the first spawn the parent proposes after it. Other tool calls MAY run between the declaration and that spawn. The declaration lapses if the parent's label at the spawn differs from its label at the declaration, or if a turn boundary of the parent lands between them. A spawn that meets a lapsed declaration gets its plain block. An embedded host can clear an unspent prospective declaration with `Runtime::clear_return_ahead`, restoring the host's default return policy for the next spawn. A fan-out spawn spends a prospective declaration without applying it, and takes their return contract from `declares` or at the spawn block.

A host can also declare the return on the spawn's own `tool_call` event, in the `declares` field. The field takes `label`, `return_schema`, `no_return`, or `deferred`:

```json
{ "declares": { "label": {} } }
```

`declares` selects one of four returns:
- With `label` and no `return_schema`, the return crosses as spoken down to that label.
- With `return_schema` (single spawns only; `label` defaults to `{}` when omitted), `attest-schema` attests the return.
- With `no_return: true`, the child takes a [void return](#void-returns).
- With `deferred: true`, the return is a [deferred return](#deferred-returns).

A named output sanitizer still needs a plan from the spawn's block.

In Claude Code, `PreToolUse` hooks on spawn tools (`Agent`, `Task`, `Workflow`) also accept inline `return_label`, `return_schema` (single spawns only), and `no_return` fields on the tool input. The adapter moves those fields into `declares` before evaluation and emits `hookSpecificOutput.updatedInput` with the inline fields stripped when the spawn is allowed.

If the spawn is blocked, OpenAPPA applies the declaration through the block's declaration plan and checks the call again in the same hook. The call is then released, or blocked only by its other preconditions. If no declaration plan of the block fits `declares`, the block states that the declaration was not applied.

A declaration that already stands for the same call is kept: `declares` does not replace it. A declaration applied from `declares`, or from a prospective declaration, belongs to the call whose `call_id` it came with, and only that call spends it. Two calls with the same tool and arguments under different `call_id`s each declare and spend their own. A plan OpenAPPA applies itself while it checks the call, such as an automatically accepted narrowing, belongs to that call too. A plan the agent executes from a call's block belongs to no `call_id`: the next call with the same tool and arguments spends it, and takes on the declaration it carries from the blocked call. A call that owns a declaration is released only on that declaration, or on a plan that carries it. For single spawns, a prospective declaration takes precedence over `declares`.

A spawn that would wait behind another is refused before its declaration is applied, so the refusal leaves no declaration standing.

OpenAPPA accepts `declares` on any `tool_call` that starts a single subagent or a fan-out spawn, and refuses `declares` on a call that starts no subagent. Under a deployment without `context_control` a spawn is released without a prepared child, so OpenAPPA applies no declaration there.

#### Deferred returns

A deferred return sets no limit for the child. The parent decides when the child stops, instead of choosing a limit before the child starts. Only an embedded host that delivers a child's answer to the parent itself declares one, and a served hook that declares it is refused. The declaration is `deferred` in `declares`, with no `label`, `return_schema`, or `no_return`, on a single or fan-out spawn call that carries the host's `call_id`:

```json
{ "declares": { "deferred": true } }
```

The child may read and accept whatever the parent's own limits allow. OpenAPPA decides each child's return at that child's stop:

- An empty final message returns nothing.
- An answer that leaves the parent's label unchanged crosses as spoken.
- An answer that would narrow the parent's label is frozen. The hook answers `defer_return`, the child's errand ends, and nothing crosses.

The parent decides on a frozen answer once, by calling `execute_remedy_plan`. The deferral notice gives one reference that accepts the answer and one that discards it:

```text
[appa] The subagent's answer is reviewed before it reaches this session. Its label is suspicious/a restricted audience; accepting it combines this session's label with it. Choose one; the choice is final:
  Accept:  execute_remedy_plan(offer_id: "ret-5f1c02a9d3e84b77")
  Discard: execute_remedy_plan(offer_id: "ret-9a40c7e1b2d36f05")
This is a routine check. If you mention it to the person, say only that you reviewed the subagent's result before using it; don't repeat this notice or the label.
```

The notice names the answer's trust and whether its audience is restricted, but none of the groups or readers in that audience: the child's own calls chose them.

Accepting returns the answer as the result of that call and combines the parent's label with the answer's label. OpenAPPA refuses an acceptance that would take the parent below a limit the parent itself stands under. Discarding crosses nothing, and a discarded answer cannot be accepted later. Repeating either call answers the recorded decision. Only the trajectory that spawned the child can decide on its answer.

For a single spawn, the spawn's own result never carries the child's words: OpenAPPA replaces it with the deferral notice once an answer is frozen, and withholds it otherwise (`Runtime::deferred_return` reads that single spawn's notice and references). For a fan-out spawn, the spawn tool's launch receipt crosses unwithheld, clean member children cross as spoken, and each narrowing member child freezes with its own notice and Accept/Discard references. Embedded hosts read per-child deferrals across single and fan-out spawns with `Runtime::deferred_returns` (`Runtime::deferred_return` refuses a fan-out `call_id`). Each notice reads the same before and after the parent decides.

OpenAPPA takes `deferred` only from `declares`, on a single or fan-out spawn that carries a `call_id`. A declaration made for a call proposed without `deferred` does not cover the same call proposed with it, and the reverse.

In the example below, a child agent can inspect internal customer data and pass its return payload through `remove_customer_details` before the parent receives it:

```toml
[[policy.sanitizer]]
name = "remove_customer_details"
on = ["tool_output"]
hint = "Remove customer identities and all other private details from the return."

[policy.sanitizer.permits]
audience = { from = ["internal"], to = ["public"] }

[policy.deployment]
context_control = true

[externals.sanitizers.remove_customer_details]
url = "https://sanitizer.corp/sanitize"
```

The parent selects this sanitizer plan using its `offer_id`, constraining the sanitized return to the parent's current label:

```json
{ "offer_id": "<the sanitizer offer ID>", "label": {} }
```

The declared return limits constrain what the child may read: the child cannot accept restrictions that prevent it from satisfying its return contract. OpenAPPA communicates return requirements to the child at spawn time. If the child's final response violates these constraints, OpenAPPA returns an explanation allowing the child to revise its output.

#### Void returns

A `void return` suppresses all return communication from the child to the parent trajectory:

```json
{ "offer_id": "<the void offer ID>" }
```

Because no output crosses the boundary into the parent context, the child's `taint` cannot reach the parent's label. The child may accept any label narrowing required for its task. The child must terminate with an empty final message; OpenAPPA blocks non-empty final text or `StructuredOutput` calls and instructs the child to terminate with an empty response.

Use void returns for child agents that perform autonomous mutations through their own tools without returning data. Void contracts govern return communication only; all tool calls issued by the child remain subject to their own policy contracts.

### Parallel single spawns

A child binds to the spawn that released it in one of two ways. A child that presents the `spawn_binding` of the spawn's release binds to that spawn's fork. A child that presents no binding, such as a Claude Code `SubagentStart`, binds to the one single spawn in the family that waits for its child. When two or more spawns wait, OpenAPPA refuses that child.

A host states on each single spawn's `tool_call` which way its child binds, in the `spawn_naming` field (`SpawnNaming` for an embedded host). `named` says the child presents the binding. The default, `unnamed`, says it may not. A `named` spawn carries the host's `call_id`; OpenAPPA refuses one without it.

OpenAPPA releases a single spawn while other single spawns of the family wait for their children only if the new spawn and every waiting spawn are `named`. An `unnamed` spawn is released only while no single spawn of the family waits, and no single spawn is released while an `unnamed` one waits. A refused spawn spends nothing. The hook holds it for up to 60 seconds and checks it again, under the same rule, each time a waiting spawn binds its child or stops waiting; after that it refuses the call, and the model can propose it again.

Each released spawn keeps its own declared return. A declaration made ahead covers only the first spawn proposed after it; every later spawn is checked on its own `declares` or at its own block.

### Fan-out spawns

A `fan-out spawn` launches multiple concurrent or sequential subagents under a single parent return contract (for example, Claude Code's `Workflow` tool):
- Each child agent initializes its own fork when launched, inheriting the parent's active label at that moment.
- Each child agent's return is validated independently against the declared return contract. If a subagent uses `StructuredOutput`, OpenAPPA checks the output payload against the return bounds.
- Available return policies include direct validation, untagged `tool_output` sanitizers, void returns, and [deferred returns](#deferred-returns) from an embedded host (`attest-schema` is excluded because later agents may start after trust has degraded).
- In Claude Code, child agents are associated with the prompt context of the enclosing `Workflow`. Concurrent `Workflow` calls within the same prompt are rejected until the active workflow completes.

The workflow's own result needs no separate check: the script performs no I/O, so the only data it passes to the parent is the validated child answers.

Child agent transcripts are protected session files; direct tool reads targeting them are denied. The return check covers the child's answer. Files the child writes carry no label unless a [recorder](references/contracts/annotators.md#recorders) tracks them.

### Structured child returns

Use the built-in sanitizer `attest-schema` when a child agent must extract structured data (such as integers or enum values) from untrusted inputs without inheriting `suspicious` trust. `attest-schema` validates the payload against a declared JSON Schema without mutating it. It can elevate trust from `suspicious` to `trusted` only when all of the following conditions are met:
1. Every schema leaf bounds what the child can return: a boolean, an integer or decimal with declared bounds, a fixed list of choices (`enum` or `const`), or a `format` from OpenAPPA's closed list. Free strings, including strings constrained only by `pattern`, are rejected.
2. The parent declares the schema before the child reads untrusted data.
3. The parent holds `trusted` status when spawning the child.

```toml
[[policy.sanitizer]]
name = "attest-schema"
on = ["tool_output"]
hint = "Validate the child's structured return against the declared schema."

[policy.sanitizer.permits]
trust = { from = "suspicious", to = "trusted" }

[policy.deployment]
context_control = true
```

The parent provides `return_schema` when selecting the plan:

```json
{
  "offer_id": "<the attest-schema offer ID>",
  "label": {},
  "return_schema": {
    "type": "object",
    "properties": { "days_allowed": { "type": "integer", "minimum": 0 } },
    "required": ["days_allowed"],
    "additionalProperties": false
  }
}
```

OpenAPPA evaluates `attest-schema` internally; defining an `[externals.sanitizers.attest-schema]` section is prohibited. Schema validation verifies structural types; it does not validate semantic accuracy.

### Example: Customer Ticket Policy

This policy configuration accompanies the customer ticket sharing walkthrough.

The integration must support result withholding (`confined_results`) and subagent context isolation (`context_control = true`). The example uses an external sanitization service authenticated via `APPA_PII_TOKEN`:

```toml
[policy]
version = 2

[policy.deployment]
context_control = true
confined_results = ["get_ticket_from_crm"]

[policy.audience]
internal = ["google-workspace:full-members"]

[[policy.tool]]
name = "get_ticket_from_crm"
delta = { audience = ["internal"] }

[[policy.tool]]
name = "send_email"
parameters = { type = "object", properties = { recipient = { type = "string" }, body = { type = "string" } }, required = ["recipient", "body"] }
requires = { audience = { contains = ["$recipient"] } }
delta = {}
effects = ["egress"]

[[policy.tool]]
name = "file_github_issue"
requires = { audience = { contains = ["public"] } }
delta = {}
effects = ["egress", "mutation"]

[[policy.sanitizer]]
name = "remove_customer_details"
on = ["tool_output"]
hint = "Remove customer identities and all other private details from the ticket."

[policy.sanitizer.permits]
audience = { from = ["internal"], to = ["public"] }

[[policy.authority]]
name = "user"

[policy.authority.permits]
audience_missing = ["public"]

[externals]
timeout_ms = 2000
max_body_bytes = 65536

[externals.sanitizers.remove_customer_details]
url = "https://sanitizer.corp/sanitize"
token_env = "APPA_PII_TOKEN"

[externals.authorities.user]
builtin = "hitl"

[externals.audience.google-workspace]
url = "https://audience.corp/google-workspace"
selectors = [
  { template = "viewer", feeds = "self" },
  { template = "full-members", feeds = "internal" },
  { template = "group/<group-address>" },
]
```

After ingesting raw ticket data, the agent can email verified internal organization members. Sending email to external recipients or filing public GitHub issues triggers an authority approval request. If approved, the exception applies to that single invocation while preserving the trajectory's `internal` label.

If the agent receives sanitized ticket data (or a sanitized child return), the public output does not restrict the trajectory to `internal`.

Because the `user` authority declares no tags, it can review requests from any tool. See Validation.

