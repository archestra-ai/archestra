---
title: Subagents
description: Let an agent delegate work to other agents, dedicated coding runtimes, external A2A agents, or a fresh copy of itself
order: 5
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

One agent with every tool and instruction quickly loses focus. Instead, give a parent agent specialist subagents and let it delegate work when needed. A subagent can be another Archestra agent, a coding worker in a [dedicated runtime](/docs/agents/runtime), or an [external A2A agent](/docs/agents/subagents/external).

![The Subagents section with Manual access, dedicated runtime and local subagents, and Weighted round robin delegation](/docs/automated_screenshots/agents-subagents_runtime-delegation.webp)

<span id="add-subagents"></span>

## Agent Runtime Delegation

When an agent delegates coding work to several runtime subagents, leaving the choice to the model creates bottlenecks. The model favors one subagent while others sit idle. A temporary error on that runtime also fails the task.

With **Agent Runtime Delegation**, Archestra routes those runs across your runtime subagents instead:

- **Direct:** The model picks which subagent to call.
- **Round robin:** Archestra rotates runs evenly across your runtime subagents.
- **Weighted round robin:** Archestra splits runs by custom weights (`1` to `1000`) in **Manual** mode. Send most traffic to a primary runtime while testing a new one on a smaller share.
- **Random:** Archestra picks a runtime subagent at random.

Whenever routing is active, Archestra retries retriable failures twice on the same subagent before failing over to the remaining runtime subagents. Subagents without a dedicated runtime stay outside this pool, so the model always picks them directly. The same routing works on an [MCP Gateway](/docs/mcp/gateway#subagents).

## Fork the Agent

Long searches and noisy tool output bloat a conversation fast. Every agent can hand a subtask to a fresh copy of itself and receive only the final answer, with no setup needed.

The agent picks the tier for each fork: **Normal** (its own model), **Smart** (a stronger model for hard reasoning), or **Fast** (a quicker, cheaper model for bulk reading and extraction).

<span id="get-trusted-answers-from-untrusted-data"></span><span id="answers-the-parent-must-accept"></span>

## Untrusted Data and Guardrails

With [Guardrails](/docs/agents/guardrails) enabled, a subagent can read untrusted input like inbound email or web pages without immediately lowering the parent's trust.

- **Structured answers:** The parent requests a bounded answer (a number in a range, yes or no, or a fixed list). Matching answers return at the parent's trust, and Archestra withholds free text or mismatched output.
- **Accept or discard:** When a free-text answer would lower trust or narrow the audience, Guardrails holds it. The parent either accepts the answer with its labels or discards it.
