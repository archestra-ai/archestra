---
title: Production
description: Prepare database recovery, public access, cluster security, and capacity before serving traffic
order: 2
---

<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Before sending production traffic through Archestra, make sure you can restore its database and keys, reach its public endpoints, and run its workloads safely.

## Releases and Backups

Test an exact release in staging before applying it to production.

- Read the release's migration and compatibility notes before a [Helm upgrade](/docs/admin/deployment/helm#upgrade).
- Use [PostgreSQL](/docs/admin/deployment/database) with backups and availability suited to your recovery requirements. The chart's bundled database has one replica.
- [Connect it](/docs/admin/deployment/database#connect-a-database) over a private network, with your cloud's identity instead of a password where your cloud supports it.
- Back up PostgreSQL together with authentication, credential-encryption, and [content-encryption keys](/docs/admin/content-encryption). Test restoring them together; losing an encryption key can make saved data unreadable.

## Public Access

Configure [Networking](/docs/admin/deployment/networking#public-urls-and-ingress) before exposing the instance.

- Use HTTPS and configure the public UI and API URLs to match your ingress.
- Test a streaming model request and an MCP tool call through the public endpoint. Set proxy timeouts for long responses.
- For MCP Apps that need persistent browser storage, configure a [sandbox domain](/docs/admin/deployment/networking#mcp-apps-sandbox).

## Cluster Security

Archestra runs code other people wrote: MCP servers, agent runs, and code sandboxes. Keep it away from the platform's keys, and keep everything except the ingress private.

- **Separate workload namespace:** set `archestra.orchestrator.kubernetes.namespace` to a namespace of its own, and create it before you install. It can enforce the `baseline` Pod Security level. To split them further, set `agentRuntimeNamespace` for Agent Runtime and `codeRuntimeNamespace` for code sandboxes. The identity that runs `helm upgrade` must be able to create Roles in these namespaces, with `escalate` on them.
  - To move workloads to a new namespace later, list the old one in `archestra.orchestrator.kubernetes.rbac.retiredNamespaces` ([`ARCHESTRA_ORCHESTRATOR_K8S_RETIRED_NAMESPACES`](/docs/admin/deployment/configuration#ARCHESTRA_ORCHESTRATOR_K8S_RETIRED_NAMESPACES)) in the same upgrade. The platform empties it; remove it from the list once the logs say it is clean.
- **Sandboxed agent runs:** set [`ARCHESTRA_AGENT_RUNTIME_RUNTIME_CLASS_NAME`](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_RUNTIME_CLASS_NAME) to a sandboxing RuntimeClass such as gVisor ([Sandboxed Runtime](/docs/agents/runtime/setup#sandboxed-runtime)). Keep [`ARCHESTRA_AGENT_RUNTIME_ALLOW_PRIVILEGED`](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_ALLOW_PRIVILEGED) off, and put runs on their own node pool with [`ARCHESTRA_AGENT_RUNTIME_NODE_SELECTOR`](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_NODE_SELECTOR).
- **Hardened pods:** by default the platform pods run as non-root UID 10001 with a read-only root filesystem, so the release namespace can enforce the `restricted` level. NFS and `hostPath` volumes must belong to UID 10001. On OpenShift, set `archestra.runAsNonRoot: false`.
- **No shell in the image:** the default `-slim` image has no shell or package manager. Run maintenance scripts with `node`, as in [Reset a Password from the CLI](/docs/admin/identity/account-security#helm-or-kubernetes).
- **Secrets in your secret manager:** sync the platform keys into a Kubernetes Secret, for example with External Secrets, and point `archestra.authSecret.existingSecretName` and `archestra.envFromSecrets` at it; Argo CD [requires this](/docs/admin/deployment/helm#install). Keep saved credentials in [Vault](/docs/admin/deployment/secret-storage#hashicorp-vault), and rotate keys with [Secret Rotation](/docs/admin/deployment/secret-rotation).
- **Workload identity for cloud access:** use GKE Workload Identity, EKS IRSA, or AKS Workload Identity instead of static keys ([Connect a Database](/docs/admin/deployment/database#connect-a-database)).
- **Private by default:** expose only the ingress, plus the [public webhook endpoints](/docs/admin/deployment/networking#public-webhook-endpoints) if you use Teams, Outlook, Slack, or Jira. Keep the control plane and the database private, set [`ARCHESTRA_METRICS_SECRET`](/docs/admin/deployment/configuration#ARCHESTRA_METRICS_SECRET), and put SSO or a VPN in front of non-production instances.
- **Enforced egress:** check that your network dataplane [enforces egress policies](/docs/admin/deployment/networking#enforce-workload-egress). Policy objects alone do not isolate workloads.
- **Verified images:** [verify](/docs/admin/deployment/verify-releases) the signed release images, and give your scanner Archestra's [VEX statements](/docs/admin/deployment/verify-releases#drop-findings-that-do-not-affect-the-image).
- **Audit logs:** send the [audit log](/docs/admin/observability/audit-logs) to your SIEM with [`ARCHESTRA_AUDIT_LOG_OTEL_ENABLED`](/docs/admin/deployment/configuration#ARCHESTRA_AUDIT_LOG_OTEL_ENABLED), next to the Kubernetes audit log.
- **Least-privilege deploys:** CI needs write access only to the release, MCP server, and environment namespaces. No one needs cluster-admin day to day.

## Cluster Capacity

Size the web pods, workers, and database for your organization with [Sizing and High Availability](/docs/admin/deployment/scaling), which also sets them up to survive a lost node or zone. Validate the size against realistic requests, payloads, and background work in staging before serving production traffic.

- Reserve separate capacity for the [code sandbox](/docs/admin/deployment/configuration#code-sandbox).

### MCP Servers

Budget extra capacity for self-hosted MCP server pods, beyond the web and worker pods.

- **Resources:** set resource defaults under `archestra.orchestrator.mcpServerResources`. For per-server changes, see [Self-Hosted Servers](/docs/mcp/servers/self-hosted#change-how-it-runs).
- **Placement:** MCP server pods inherit the platform pod's node selector and tolerations; `archestra.nodeSelector` and `archestra.tolerations` set shared placement defaults. There is no separate MCP-only node-pool setting in Helm, and inherited selectors still apply to custom server YAML.
- **Scaling:** use node autoscaling to add capacity on compatible nodes as servers start. The web HPA does not scale MCP server pods; optional [idle hibernation](/docs/mcp/servers/self-hosted#idle-hibernation) releases unused capacity.

### Agent Runtime

Size runtime capacity separately from the web and worker pods. Follow [Runtime Setup](/docs/agents/runtime/setup) for storage and node placement.

Use [node autoscaling](https://kubernetes.io/docs/concepts/cluster-administration/node-autoscaling/) on the runtime node pool so the cluster can add capacity as runs create pods. Account for each run's configured CPU, memory, and persistent volume, plus [warm-pool spares](/docs/agents/runtime/setup#warm-pools). The web HPA does not scale runtime pods or cluster nodes.

## Infrastructure as Code

Manage Archestra resources such as agents, MCP server installations, and environments declaratively after installing the platform.

- **Terraform:** use the [Terraform provider](https://registry.terraform.io/providers/archestra-ai/archestra/latest/docs).
- **Crossplane:** use the [Crossplane provider](https://marketplace.upbound.io/providers/archestra/provider-archestra/v3.0.3) to declare Archestra resources as Kubernetes objects.

Use a dedicated [service account](/docs/reference/api#service-accounts) for automation. The [provider repository](https://github.com/archestra-ai/terraform-provider-archestra) contains source code and examples for both providers.

### Lock Objects Managed as Code

An edit made in the app to an object your code manages is lost at the next apply. To stop that, enter a label in **Settings → Auth → Lock Objects Managed as Code** as `key:value`, for example `managed-by:terraform`, and put it on the objects your code manages.

- An object with the label is read-only in the app for everyone, administrators included. Only a service account can change it, delete it, or remove the label.
- Everyone can still use it: chat with the agent, send requests through the key, sync the connector, store a new value in a credential, assign a role, run a schedule now.
- A person can clone it; the copy has no label. The trash is not locked.
- A person cannot delete a project or agent, even from the trash, while deleting it would also remove a labelled schedule or Slack bot.
- Only an administrator or a service account can set or clear the label. Clearing it unlocks everything.
