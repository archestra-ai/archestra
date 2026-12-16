---
title: Skill and Sandbox Metrics
description: Look up skill activations, context tokens, sandbox commands, and runtime status.
order: 6
---

<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Track skill activations and Code Sandbox command outcomes.

## Metrics

| Metric | Labels | Measures |
| --- | --- | --- |
| <span id="skill_activations_total"></span>`skill_activations_total` | `activation_type` | [Skill](/docs/agents/skills) activations: `slash_command`, `chat_attachment`, [`load_skill`](/docs/reference/archestra-mcp-server#load_skill), or `delegation` |
| <span id="skill_context_tokens_total"></span>`skill_context_tokens_total` | `activation_type` | Tokens that skill activations added to model context |
| <span id="sandbox_commands_total"></span>`sandbox_commands_total`, <span id="sandbox_command_duration_seconds"></span>`sandbox_command_duration_seconds` | `status` | [Code Sandbox](/docs/agents#code-sandbox) commands: `ok`, `script_error`, `timeout`, or `runtime_error` |
| <span id="sandbox_runtime_errors_total"></span>`sandbox_runtime_errors_total` | `code` | Sandbox runtime errors. `engine_unreachable` means sandbox pods cannot be started or reached. |
| <span id="sandbox_runtime_status"></span>`sandbox_runtime_status` | `status` | `1` for the runtime's current status: `disabled`, `initializing`, `ready`, `error`, or `stopped` |
| <span id="sandbox_phase_duration_seconds"></span>`sandbox_phase_duration_seconds` | `phase` | Time in each phase of a sandbox run: `admission` (waiting under the runtime's concurrency cap), `spare_lookup` (taking a warm-pool pod), `create` (starting a pod on demand), `running_wait` (waiting for a run's pod to start), and `exec` (running the request in the pod). A retried run observes its phases again. |
| <span id="sandbox_pool_lookups_total"></span>`sandbox_pool_lookups_total` | `result` | Warm-pool lookups when a run needs a new pod: `hit`, or a miss as `contended` (running spares were there, but no claim on one succeeded), `starting` (spares were still starting), `aged` (spares were too old or had ended), `empty`, or `error` (spares could not be listed) |
