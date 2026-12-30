---
title: Agent Runtime Setup
sidebarTitle: Setup
description: Prepare Kubernetes nodes and storage for Agent Runtime
order: 1
---

<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Each run is a pod with its own persistent volume, which Archestra creates through the Kubernetes API. Nothing else needs to be installed in the cluster.

## Cluster Prerequisites

1. **Connect the cluster.** When Archestra runs in it, set [`ARCHESTRA_ORCHESTRATOR_LOAD_KUBECONFIG_FROM_CURRENT_CLUSTER=true`](/docs/admin/deployment/configuration#ARCHESTRA_ORCHESTRATOR_LOAD_KUBECONFIG_FROM_CURRENT_CLUSTER); otherwise set [`ARCHESTRA_ORCHESTRATOR_KUBECONFIG`](/docs/admin/deployment/configuration#ARCHESTRA_ORCHESTRATOR_KUBECONFIG). The quickstart Docker image needs neither.
2. **Storage:** a storage class with dynamic `ReadWriteOnce` provisioning, set in [`ARCHESTRA_AGENT_RUNTIME_WORKSPACE_STORAGE_CLASS`](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_WORKSPACE_STORAGE_CLASS). Use `WaitForFirstConsumer` for zonal disks. Node-local storage loses files when a node goes.
3. **Nodes:** Linux nodes that can run the runtime images. To choose which, declare a [node pool](/docs/admin/environments#node-pools).
4. **Kubernetes 1.29 or later.** Each run pod starts the sidecar that holds the run's credentials as a native sidecar container, which older versions don't run.
4. **Egress:** runs reach the image registry, DNS, and Archestra's API, proxy, and gateway.
5. **Check:** **Settings → Agents → Runtimes → Runtime backend** shows the cluster. Start a run on an agent with a dedicated runtime.

| Cluster | What to Check |
| --- | --- |
| GKE | The Persistent Disk CSI driver. Autopilot and GKE Sandbox allow no privileged containers. |
| AKS | Azure Disk CSI, Pod Security, and Azure Policy. |
| EKS with EC2 nodes | The EBS CSI driver and its IAM permissions. |
| EKS Auto Mode | A storage class with `ebs.csi.eks.amazonaws.com`, and a compatible NodePool. |
| EKS with Fargate | Fargate cannot mount EBS volumes. Add an EC2 node group with the EBS CSI driver, select it with a [node pool](/docs/admin/environments#node-pools), and keep runtime namespaces out of your Fargate profiles. |
| Self-managed | An OCI runtime, a CSI driver, and a dynamic storage class. |

## Sandboxed Runtime

A run executes code an agent wrote. In production, give it its own kernel with gVisor or Kata Containers, so an escape from the container does not reach the node. Set the runtime up in the cluster, then name its RuntimeClass in a [node pool](/docs/admin/environments#node-pools):

:::tabs
@tab AWS
Install [gVisor](https://gvisor.dev/docs/user_guide/containerd/quick_start/) or [Kata Containers](https://github.com/kata-containers/kata-containers/tree/main/docs/install) on a tainted node group, and create a RuntimeClass for it (`runsc` for gVisor, `kata-qemu` from [kata-deploy](https://github.com/kata-containers/kata-containers/tree/main/tools/packaging/kata-deploy)) whose `scheduling` targets those nodes.
@tab Google Cloud
Create a [GKE Sandbox](https://cloud.google.com/kubernetes-engine/docs/how-to/sandbox-pods) node pool with `gcloud container node-pools create <pool> --cluster=<cluster> --sandbox=type=gvisor`, and use `gvisor`. Autopilot supports `gvisor` without a node pool.
@tab Azure
Add a [Pod Sandboxing](https://learn.microsoft.com/en-us/azure/aks/use-pod-sandboxing) node pool with `az aks nodepool add --os-sku AzureLinux --workload-runtime KataVmIsolation` on a VM size with nested virtualization, and use `kata-vm-isolation`.
:::

```yaml
archestra:
  orchestrator:
    kubernetes:
      nodePlacements:
        - name: sandboxed
          nodeSelector:
            archestra.io/pool: sandboxed
          runtimeClassName: gvisor
```

Then open **Settings → Environments → Kubernetes defaults** and choose the pool for agent runs.

- New runs start on it. Check the `RUNTIME` column: `kubectl get pods -n <namespace> -l archestra.io/agent-workspace -o custom-columns=NAME:.metadata.name,RUNTIME:.spec.runtimeClassName`.
- If the RuntimeClass does not exist, the platform logs an error and runs fail with a reason that names it.
- The pool's `nodeSelector` must match the nodes that serve the RuntimeClass.

## Spot Nodes and Node Loss

When a run's pod is lost (a reclaimed spot node, a scale-down, a drain, an eviction), its files and conversation survive, but the command that was running does not. By default the run stops as failed, with [`turn.interrupted` or `pod.evicted`](/docs/agents/runtime#read-why-a-run-failed).

On spot or preemptible nodes, set [`ARCHESTRA_AGENT_RUNTIME_AUTO_CONTINUE_INTERRUPTED_TURNS=true`](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_AUTO_CONTINUE_INTERRUPTED_TURNS). Archestra then starts a new turn in the same workspace and tells the agent to check whether its last command finished. It stops after three interruptions in an hour. Leave it off when agents run commands that must not run twice unchecked, such as deploys or migrations.

## Runtime Tiers

Tiers set each run's CPU, memory, and disk. Edit them in **Settings → Agents → Runtimes → Runtime tiers**. A new organization starts with `S` (2 CPU, 4 GiB), `M` (4 CPU, 8 GiB, the default), and `L` (8 CPU, 16 GiB).

![The Runtime tiers table in Settings](/docs/automated_screenshots/agents-runtime-setup_runtime-tiers.webp)

- **Memory:** set the request and limit independently of CPU, for example 0.5 CPU with 8 GiB. Left blank, the request is twice the CPU request, and the limit is twice the larger of the memory request and the CPU limit (the CPU request when CPU has no limit). A blank CPU limit leaves CPU uncapped.
- **Disk:** each run's volume, in GiB. Blank uses [`ARCHESTRA_AGENT_RUNTIME_WORKSPACE_STORAGE_SIZE`](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_WORKSPACE_STORAGE_SIZE). Runs that build images or run Kubernetes in Docker need about 60 GiB.
- **Pooled:** the tier keeps [warm spares](#warm-pools).

![A runtime tier with 0.5 CPU and an 8 GiB memory request and limit](/docs/automated_screenshots/agents-runtime-setup_tier-memory.webp)

Each agent picks a [**Default tier**](/docs/agents/runtime#limits) and an optional **Scaleup tier**, the largest a run may request. **Disable autoscaling** keeps it on the default.

A run's pod sees its tier in environment variables:

- `ARCHESTRA_AGENT_RUNTIME_TIER`, `ARCHESTRA_AGENT_RUNTIME_MAX_TIER`, `ARCHESTRA_AGENT_RUNTIME_TIERS`: its tier, the agent's scaleup tier, and the tiers it may move to (JSON, with sizes).
- `ARCHESTRA_AGENT_RUNTIME_POD_CPU_REQUEST`, `ARCHESTRA_AGENT_RUNTIME_POD_CPU_LIMIT`, `ARCHESTRA_AGENT_RUNTIME_POD_MEMORY_REQUEST`, `ARCHESTRA_AGENT_RUNTIME_POD_MEMORY_LIMIT`: its size. The CPU limit is set only when the tier has one.
- `ARCHESTRA_AGENT_RUNTIME_POD_CPUS`: whole CPUs to work in parallel (the CPU limit, else the request, rounded up).
- `GOMAXPROCS`, `CARGO_BUILD_JOBS`, `RAYON_NUM_THREADS`: set to that CPU count unless the agent sets its own. `ARCHESTRA_AGENT_RUNTIME_SIZED_ENV` lists the ones the platform set.
- A run served from a larger tier's warm pool gets the larger tier's values.

## Warm Pools

Spare pods make runs start faster. Set [`ARCHESTRA_AGENT_RUNTIME_WARM_POOL_SIZE`](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_WARM_POOL_SIZE) to the spares per pool (`0` removes unused spares).

- Agents share a pool when their image, tier, node pool, and network policy match. Only pooled tiers get one; new organizations pool `S` and `M`.
- At most [`ARCHESTRA_AGENT_RUNTIME_WARM_POOL_MAX_POOLS`](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_WARM_POOL_MAX_POOLS) pools (4 by default), for the agents that ran most recently. Agents idle for 7 days, and `:latest` images, get none.
- Spares reserve CPU, memory, and disk, but hold no credentials or network access until a run takes one.
- Don't point an HPA at the pools; grow the cluster with [node autoscaling](/docs/admin/deployment/production#agent-runtime).

## Privileged Containers

Only Docker-in-Docker or nested Kubernetes needs privilege. Set [`ARCHESTRA_AGENT_RUNTIME_ALLOW_PRIVILEGED=true`](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_ALLOW_PRIVILEGED), turn on elevated permissions on the agent, and put these runs on their own tainted [node pool](/docs/admin/environments#node-pools): declare one with `allowPrivileged: true`, then choose it for privileged runs under **Settings → Environments → Kubernetes defaults**.

- With Kata, a privileged run stays in its VM. gVisor cannot run privileged containers, so the run uses the node's default runtime and shares its kernel. A RuntimeClass whose name contains `gvisor` or `runsc` counts as gVisor.
- After resuming a run, restart Docker and its services.
- A privileged run can reach the node, and through it the credentials the run's sidecar holds. Give privilege only to Agents you would trust with those credentials.

<!-- SPDX-SnippetBegin -->
<!-- SPDX-SnippetCopyrightText: 2026 Archestra Inc. -->
<!-- SPDX-License-Identifier: LicenseRef-Archestra-Enterprise -->
## Runtime Image Cache

Archestra prefetches maintained catalog images onto the nodes of the organization's node pool for agent runs, or onto every node when it has none. Registry and tag settings follow [`ARCHESTRA_AGENT_RUNTIME_IMAGE_REGISTRY`](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_IMAGE_REGISTRY) and [`ARCHESTRA_AGENT_RUNTIME_IMAGE_TAG`](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_IMAGE_TAG). Custom images download when a run starts.

Prefetch uses the runtime namespace's default ServiceAccount image pull secrets. Each image consumes disk on every matching node; to prefetch only the catalog images your Agents run, set [`ARCHESTRA_AGENT_RUNTIME_IMAGE_PREFETCH_SCOPE`](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_IMAGE_PREFETCH_SCOPE) to `in-use`. Fresh nodes still need their first download; an unavailable image does not block other launches.

<!-- SPDX-SnippetEnd -->

## Upgrades

Upgrading Archestra moves agents made from catalog templates onto the new maintained image. New runs start on it, retained workspaces move on their next turn with their files and conversation, and a running turn finishes on its old image. Custom images, and maintained images pinned by digest alone, run as saved.

## Troubleshooting

Chat shows a run's startup error.

- **Runtime unavailable:** check **Settings → Agents → Runtimes → Runtime backend**.
- **Run waits on storage:** check the storage class and its capacity.
- **Image pull fails:** check the image name, registry access, and pull credentials.
- **Scheduled runs keep getting skipped:** a [scheduled task](/docs/chat/projects#scheduled-tasks) skips a tick while its last run is unfinished. Open the skipped entry, click **Inspect previous run**, and **Stop** it if needed. To cap future runs, use **Maximum duration settings**.
