---
title: Environments
description: Separate staging and production resources and workload networks
order: 3
---

<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Keep a staging agent away from production tools and knowledge, and give its workloads a different network policy. Environments separate resource sets inside one Archestra organization.

<span id="cluster-support"></span>

<span id="cost-limits"></span>

<span id="domain-presets"></span>

## Creating an Environment

Create an environment before assigning resources to it; existing resources stay where they are.

1. With [`environment:create`](/docs/reference/permissions#environment:create), open **Settings → Environments** and click **Add environment**.
2. Enter a name and, for Kubernetes workloads, a namespace. Select a network egress policy when needed.
3. Save and confirm the environment appears in the list.
4. On a new agent or MCP server's **Configuration** step, select it. Confirm the saved resource shows the intended environment.

![Deployment environments in Settings](/docs/automated_screenshots/platform-environments_overview.webp)

## The Default Environment

An unset environment means **Default**, a peer of named environments rather than access to all of them. Default has its own network policy, and runs on the organization's [Kubernetes defaults](#node-pools).

Tools and knowledge in Default do not automatically become available to production agents. [MCP Apps](/docs/chat/apps) are the exception: they accept Default-environment tools alongside their own environment's tools.

## Where New Resources Land

Choose a landing environment to stop new resources accumulating in Default.

1. Add at least one named environment in **Settings → Environments**.
2. Under **Default environments**, choose an environment separately for MCP servers, apps, agents, gateways, and knowledge connectors. Each choice saves as you make it.
3. Check the environment on the next resource you create.

An explicit selection on the create form wins, including Default. If the creator cannot deploy into the landing environment, creation falls back to Default. Changing this setting never moves existing resources.

## Deploy Permissions

Restrict who can deploy into production through the environment's [permissions](/docs/admin/access-control#granular-access-control).

1. Open the environment's permissions.
2. Remove the grant to **Everyone in the organization** that new environments start with.
3. Grant **Can use** to the people or teams allowed to deploy there.

**Can use** covers agents, MCP gateways, MCP servers, skills, apps, and knowledge connectors. To let someone deploy only some of these, such as agents and apps but not MCP servers, clear the other kinds under **Can use**.

- Default stays open to anyone who can create the resource.
- Roles that could deploy only some kinds into restricted environments before the upgrade to 1.4 keep those limits.

## Node Pools

Give pods nodes of their own, for example to keep agents that read public issues off the nodes everything else runs on.

1. Declare the pools, and any extra namespaces, in the Helm values:

   ```yaml
   archestra:
     orchestrator:
       kubernetes:
         nodePlacements:
           - name: untrusted
             nodeSelector:
               archestra.io/pool: untrusted
             runtimeClassName: gvisor # optional
             allowPrivileged: false # default
         rbac:
           environmentNamespaces:
             - untrusted-runs
   ```

2. Taint the pool's nodes with the same `key=value` and `NoSchedule` to keep other pods off them.
3. Choose where pods run. The most specific choice wins:

| Where | Applies to |
| --- | --- |
| An agent, under **Environment → Where runs start** | That agent's [Agent Runtime](/docs/agents/runtime) runs. Takes a namespace, a node pool, or both. |
| An environment, under **Node pool** | Runs and self-hosted MCP servers in that environment. Its MCP servers restart. |
| **Settings → Environments → Kubernetes defaults** | Everything that chose nothing: a namespace and node pool for agent runs, a node pool for privileged runs, and a namespace and node pool for MCP servers. |

An agent that runs elsewhere stays in its environment: it keeps that environment's tools, knowledge, and network egress. So an agent that reads untrusted input can use production tools from nodes of its own. Setting it takes [`environment:update`](/docs/reference/permissions#environment:update).

- [Privileged](/docs/agents/runtime/setup#privileged-containers) runs are refused on a pool without `allowPrivileged: true`.
- Archestra does not check that matching nodes exist. A wrong selector leaves pods pending.
- Removing a pool or namespace that is still chosen blocks the runs and MCP server deployments that use it until you choose another.

## Trusted Image Registries

List trusted registries on an environment to require approval for MCP server images from other sources. An empty list allows any image.

## Tool, Knowledge, Skill, and Subagent Isolation

An agent or gateway sees resources from its own environment, with two shared-resource exceptions.

| Resource | Available to an agent or gateway |
| --- | --- |
| MCP tools and registry entries | Servers in the same environment, plus servers shared with it. Two environments can each hold a server of the same name, and each agent's calls reach the server in its own environment. |
| Knowledge connectors | Only connectors in the same environment. |
| Subagents | Only delegation targets in the same environment. |
| [Skills](/docs/agents/skills) | Skills restricted to that environment, or to no environments. A skill naming a subagent also needs that agent in the same environment. |
| Built-in servers and skills | Always available, including Archestra's own tools and Playwright. |

These rules apply to both manual assignments and execution. An app created from a chat uses its agent's environment.

To use one MCP server in more environments, pick them under **Advanced → Also available in** on the server. A self-hosted server then runs a copy in each, in that environment's namespace and under its egress policy, and agents reach the copy in their own environment. A remote server must pass each environment's egress policy. Default can't be picked, and the server's name must be free in each environment.

## Network Egress Policies

Archestra runs self-hosted MCP servers, [code sandboxes](/docs/agents#code-sandbox), and [coding agent workspaces](/docs/agents/runtime#environments-and-network-egress) in your Kubernetes cluster. So you can use Kubernetes network policies to limit what they can connect to. For example, let staging reach the public internet, and let production reach only your own APIs.

To set a policy, go to **Settings → Environments**, edit an environment, and open the **Network Egress Policy** tab. Under **Egress**, pick one:

| Egress | What they can reach |
| --- | --- |
| **Block all** | Nothing. |
| **Allowlist** | Only the domains and CIDRs that you list. |
| **Public internet** | The public internet, but not your internal network. To add one internal service, enter its range under **Additional allowed CIDRs**. |

An environment without a policy uses the policy of the default environment. If that has none, the built-in default policy applies.

Your cluster must [enforce network policies](/docs/admin/deployment/networking#enforce-workload-egress). Creating a policy alone does not prevent MCP servers, agents, and code sandboxes from reaching an address that the policy blocks.

<span id="egress-on-docker"></span>

> **On Docker** there are two choices: **Block all** and **Any address**. Any address applies when no policy is set, and it includes your internal network and the cloud metadata service. A **Public internet** policy saved earlier works as **Any address**, so review your policies before you switch. A server under an **Allowlist** does not start. Servers can reach others in their own environment, but not in another one, as long as Archestra itself runs in a container. Archestra gives a server with **Block all** a closed network of its own, where it can reach only Archestra. This needs Docker 28 or newer, and for an HTTP server, Archestra itself in a container. See [Run on Docker without Kubernetes](/docs/mcp/servers/self-hosted#run-on-docker-without-kubernetes).

### Built-in Default Policy

<span id="the-public-internet-floor"></span>

By default, Archestra applies a built-in network policy in Kubernetes. MCP servers, agents, and code sandboxes can reach the public internet, but not your internal network. For example, an MCP server can call `api.github.com`, but it can't connect to your database or get the cloud credentials of the machine it runs on.

It blocks the addresses below:

| Blocked | Examples | Ranges |
| --- | --- | --- |
| Internal networks | Your databases, other services in the cluster, company systems on the same network | `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `fc00::/7` |
| Cloud metadata service | The address on every AWS, Google Cloud, or Azure machine that hands out the machine's cloud credentials | `169.254.0.0/16`, `168.63.129.16/32`, `fe80::/10` |
| Loopback and reserved ranges | `localhost` | `127.0.0.0/8`, `0.0.0.0/8`, `::1/128`, `64:ff9b::/96` |

To add an allowed address, change the environment's policy to **Public internet** and add the service's range under **Additional allowed CIDRs**.

### Give One Agent Its Own Policy

Lock one agent down, or open it up, without moving it to another environment. Edit the agent, open the **Advanced** step, and under **Network egress** set **Policy** to **Custom for this agent**.

- The agent's policy replaces its environment's for its code sandbox and its [Agent Runtime](/docs/agents/runtime#environments-and-network-egress) workspaces. Its MCP servers keep the environment's policy.
- Setting or clearing it takes [`environment:update`](/docs/reference/permissions#environment:update), because it overrides an environment policy.
- Choose **Inherit from environment** to go back to the environment's policy.

Remote MCP servers run elsewhere. Archestra checks its connection to their URL host when the entry is saved and on every connection, but cannot constrain what the remote server reaches downstream. A tightened policy can therefore block calls to an existing remote server.

Your cluster must [support and enforce the selected rules](/docs/admin/deployment/networking#enforce-workload-egress). Start an allowlist with **Common Dependencies** or **Package Managers**, then add your APIs and private registries.

Set [cost limits](/docs/llm-proxy/cost-controls) per environment when staging and production need separate budgets.
