---
title: Helm
description: Install, verify, scale, and upgrade Archestra on Kubernetes
order: 1
---

<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Install Archestra's web and worker pods, database, and workload permissions with the Helm chart. You need a Kubernetes cluster, Helm 3 or later, and `kubectl` access. Check [Production](/docs/admin/deployment/production) before exposing a shared instance.

Web pods serve the UI, API, LLM Proxy, and MCP Gateway. Workers process background jobs such as connector syncs and embeddings. Both use PostgreSQL; self-hosted MCP servers and agent runtimes run in separate pods.

```mermaid
flowchart LR
    Clients[Users and clients] --> Ingress[Ingress]
    Ingress --> Web[Web pods]
    Web --> Providers[Model providers]
    Web --> Workloads[MCP servers and agent runtimes]
    Web --> DB[(PostgreSQL)]
    Workers[Worker pods] --> DB
    class Web,Workers accent
    class Clients,Providers external
```

## Install

Keep deployment-specific settings in `values.yaml` so upgrades use the same configuration.

1. Choose an exact version from [GitHub Releases](https://github.com/archestra-ai/archestra/releases) and download its chart defaults. Tags ending in `-rc.N` are release candidates:

   ```bash
   export ARCHESTRA_VERSION="1.6.0-rc.9" # x-release-please-version
   helm show values \
     oci://ghcr.io/archestra-ai/helm-charts/archestra-platform \
     --version "$ARCHESTRA_VERSION" > values.yaml
   ```

2. Edit `values.yaml` for your [PostgreSQL database](/docs/admin/deployment/database), [public URLs and ingress](/docs/admin/deployment/networking), and [secret storage](/docs/admin/deployment/secret-storage). Use `archestra.env` for non-secret values and `archestra.envWithValueFrom` or `archestra.envFromSecrets` for Secret references.
3. Install the selected version:

   ```bash
   helm upgrade archestra-platform \
     oci://ghcr.io/archestra-ai/helm-charts/archestra-platform \
     --version "$ARCHESTRA_VERSION" \
     --install --namespace archestra --create-namespace \
     --values values.yaml --wait
   ```

The chart generates and preserves authentication and credential-encryption keys. Back them up with your database. To supply existing keys, set `archestra.authSecret.existingSecretName`; the default key names are `auth-secret`, `session-secret`, `secrets-encryption-secret`, and `offer-signing-secret`.

If a tool renders the chart with `helm template`, such as Argo CD, set `archestra.authSecret.existingSecretName`. Those tools cannot read the generated Secret, so every sync would replace the keys and leave stored credentials unreadable.

To use different key names, configure them explicitly. Environment-variable-safe names also let you load the same Secret through `archestra.envFrom` on clusters that reject hyphens in environment variable names:

```yaml
archestra:
  authSecret:
    existingSecretName: archestra-auth
    existingSecretKey: ARCHESTRA_AUTH_SECRET
    existingSessionSecretKey: ARCHESTRA_AUTH_SESSION_SECRET
    existingSecretsEncryptionSecretKey: ARCHESTRA_SECRETS_ENCRYPTION_SECRET
    existingOfferSigningSecretKey: ARCHESTRA_OPENAPPA_OFFER_SIGNING_SECRET
```

### DNS Discovery

In-cluster installations can discover the DNS resolver from the platform pod's DNS configuration without creating resources in `kube-system`. Environment egress policies use that resolver to allow DNS lookups for MCP servers, agents, and sandboxes.

If workloads use a different resolver or discovery fails, configure verified addresses:

```yaml
archestra:
  orchestrator:
    kubernetes:
      clusterDnsIps:
        - 172.20.0.10 # Replace with your cluster's resolver IP.
```

Alternatively, set `archestra.orchestrator.kubernetes.rbac.kubeDnsServiceRead: true` to grant the platform service account `get` on the `kube-system/kube-dns` Service. This creates a Role and RoleBinding in `kube-system`; the installer and any GitOps project must permit managing both resources there. Creating the platform service account alone does not grant the installer this access.

Disabling an existing DNS reader grant does not guarantee Helm removes its Role and RoleBinding when the installer lacks access to `kube-system`. Have an operator with access to that namespace remove the release's DNS reader objects.

On EKS Auto Mode, check that workload DNS lookups succeed after deployment. If no resolver can be determined, [egress policies](/docs/admin/deployment/networking#enforce-workload-egress) omit the DNS bootstrap exception rather than allowing port 53 to arbitrary destinations.

### Keep People Out of the Credential Sidecar

Agent Runtime and MCP server pods run a `runtime-egress` sidecar that holds credentials their workload only sees as placeholders. On clusters with the `ValidatingAdmissionPolicy` API (Kubernetes 1.30 or later), the chart adds a cluster-scoped policy and binding that deny `kubectl exec` and `kubectl attach` into that container, and debug containers that target it or mount its credential volumes, in every namespace the platform runs workloads in. Only the platform's service account is exempt.

The installer and any GitOps project must be allowed to manage `ValidatingAdmissionPolicy` and `ValidatingAdmissionPolicyBinding` objects. To let a break-glass user or group in, list them; to leave the policy out, turn it off:

```yaml
archestra:
  orchestrator:
    kubernetes:
      egressSidecarAccessPolicy:
        enabled: true
        exemptUsers: []
        exemptGroups: [] # For example, a break-glass group.
```

The policy does not stop anyone who can read Secrets in those namespaces, because the sidecar's credentials are in a Secret. Grant exec and Secret access separately.

### Verify the Installation

Confirm the rollout completes, then forward the service port for a local check before configuring ingress:

```bash
kubectl --namespace archestra rollout status deployment/archestra-platform
kubectl --namespace archestra port-forward svc/archestra-platform 3000:3000
```

Open <http://localhost:3000> and [connect a client](/docs/get-started/connect). Send a model request and find it in **Logs → LLM Proxy**. The readiness endpoint, <http://localhost:3000/ready>, returns HTTP 503 until the API is ready.

## Scale Web and Worker Pods

Enable the chart's HorizontalPodAutoscaler (HPA) when web traffic varies with load. Your cluster needs the [resource metrics API](https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/#support-for-metrics-apis), usually provided by Metrics Server:

```yaml
archestra:
  horizontalPodAutoscaler:
    enabled: true
    minReplicas: 2
    maxReplicas: 5
```

The HPA scales web pods only. Without it, set `archestra.replicaCount`; set `archestra.worker.replicaCount` for workers. [Size database connection capacity](/docs/admin/deployment/database#connection-capacity) for the HPA's maximum replicas and rollout overlap.

Start from the [size](/docs/admin/deployment/scaling#pick-a-size) closest to your organization, then adjust `archestra.resources` and `archestra.worker.resources` for pod sizing. To spread pods across zones and keep serving through node drains, use the [high-availability values](/docs/admin/deployment/scaling#run-without-a-single-point-of-failure).

Agent Runtime pods scale separately from web and worker pods. See [production runtime capacity](/docs/admin/deployment/production#agent-runtime) for node autoscaling and [Runtime Setup](/docs/agents/runtime/setup) for cluster prerequisites.

## Upgrade

<!-- Describe the current chart behavior and supported upgrade procedure here. Do not add version-specific migration histories or before/after release narratives; those belong in release notes. -->

Use the installation command with the selected version and your current values after completing the [production release checks](/docs/admin/deployment/production#releases-and-backups).

Update `archestra.imageTag` in your values file too: an old values file or `--reuse-values` can keep the old image. Confirm the migration Job succeeds, the rollout completes, and a model request appears in the logs. Keep `archestra.migrationJob.enabled` enabled unless your pipeline applies migrations separately.

### Let Active Requests Finish

When a web pod is told to stop, two things happen in order:

1. **It keeps serving** for `archestra.shutdown.preStopSeconds` (default `30`), while load balancers stop routing to it.
2. **It drains** for `archestra.shutdown.requestDrainSeconds` (default `60`). New requests are refused, and LLM and MCP calls already in progress can finish. At the deadline, whatever is left is cut off.

Tune the two settings to your deployment:

- Clients see `Server is shutting down` during a rollout: raise `preStopSeconds`.
- Long requests get cut off: set `requestDrainSeconds` above your longest request.

Leave `archestra.terminationGracePeriodSeconds: null` and the chart sizes the pod limit for both. An explicit value must cover both. See [shutdown settings](/docs/admin/deployment/configuration#shutdown) for the full budget.

Draining does not extend provider, MCP upstream or client timeouts. A tool call cut off at the deadline may already have had its effect, so retry it only if the tool is idempotent or you have checked the result.

For Docker, set the same [shutdown environment variables](/docs/admin/deployment/configuration#shutdown) and allow at least `max(drain, worker timeout) + cleanup + 40` seconds in `docker stop --time` or Compose's `stop_grace_period`.

New companion and agent runtime images are published at `ghcr.io/archestra-ai`. The main platform image remains at `archestra/platform` on Docker Hub; the chart runs its `<version>-slim` tag. If you mirror images internally, mirror that tag, import the release’s companion images from GHCR, and preserve your Helm registry overrides. Existing releases remain at their original addresses.

## Uninstall

`helm uninstall` keeps the bundled database's disk. To start fresh, delete it too, as in [Bundled Database](/docs/admin/deployment/database#bundled-database).
