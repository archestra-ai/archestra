---
title: Upgrade from v1.4 to v1.5
description: What v1.5 changes for your deployment, and the exact steps to upgrade from v1.4 with Helm or Docker
order: 11
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Upgrading to v1.5 needs a short stop: one migration removes a database column that v1.4 reads for every credential, so stop v1.4 before v1.5 migrates. Take a backup first; it is your only way back to v1.4.

## What Changes for Your Deployment

Each change below needs something from you. Handle the first section while v1.4 still runs.

### Removed in v1.5

- **Read-only Vault.** `READONLY_VAULT` as [`ARCHESTRA_SECRETS_MANAGER`](/docs/admin/deployment/configuration#ARCHESTRA_SECRETS_MANAGER), team Vault folders, and `ARCHESTRA_DATABASE_URL_VAULT_REF` are removed. The migration stops, without changing anything, with `Secret storage needs reconfiguration before this upgrade` while any credential still points at a read-only Vault path, and v1.5 does not start with `READONLY_VAULT`. While v1.4 runs, switch [`ARCHESTRA_SECRETS_MANAGER`](/docs/admin/deployment/configuration#ARCHESTRA_SECRETS_MANAGER) to `DB` or `VAULT`, enter those credentials again, and pass the database URL in [`ARCHESTRA_DATABASE_URL`](/docs/admin/deployment/configuration#ARCHESTRA_DATABASE_URL). [Before You Upgrade](#before-you-upgrade) has the check.
- **`agent:configure-runtime` permission.** Custom roles that held it get **Can use and configure** on every [Agent Runtime](/docs/agents/runtime) instead. Update role automation to grant runtime access.
- **Platform Admin and identity providers.** Platform Admin can no longer create or edit [identity providers](/docs/admin/identity). A provider's settings decide which outside identity signs in as which member and with what role, so editing them amounts to signing in as another member, which Platform Admin already cannot do. Have an Admin make SSO changes.
- **Adoption page and Client connections log.** The **Adoption** page, `/api/connected-clients/adoption`, `/adoption/usage`, and `/api/connected-clients/log` are removed. Use [`GET /api/statistics/agent-usage`](/docs/insights/usage#agents-sources-and-external-clients); connects and disconnects are in the audit log.

### Clients That Stop Working

- **Renamed Agent Runtime tools.** `start_run`, `get_run`, `steer_run`, `cancel_run`, `post_run_message`, and `post_run_file` are now [`start_agent_run`](/docs/reference/archestra-mcp-server/agents#start_agent_run) and the matching `*_agent_run` tools. `list_runs` is removed, with its tool assignments. Update prompts, Guardrails rules, and automation that name them.
- **OAuth client APIs.** `/api/llm-oauth-clients` and `/api/mcp-oauth-clients` return `404`. Use `/api/oauth-clients`.
- **Default model API.** `/api/members/default-model` is removed. Set the organization's default model under **Settings → Agents**.
- **Permission names in automation.** `llmCost` is now [`usage`](/docs/reference/permissions#usage:read). Guardrails records moved from `log` to `guardrailsLog`. Custom roles are converted for you; update scripts and Terraform that grant `llmCost` or rely on `log` for Guardrails records.
- **Shell access to the platform pods.** The chart's `-slim` image has no shell, package manager, or `curl`. `kubectl exec … -- sh` fails: run maintenance scripts with `node`, as in [Reset a Password from the CLI](/docs/admin/identity/account-security#helm-or-kubernetes).
- **`X-Archestra-Unattended`.** The header is ignored. Only [Agent Runtime](/docs/agents/runtime) runs count as unattended.

### Behavior Changes

- **Spend limits count more.** Every request is now charged to its budgets, including cache tokens at each provider's prices, and budget checks fail closed. Limits are reached sooner: review them under [Limits](/docs/llm-proxy/cost-controls/limits). A request whose usage cannot be recorded gets `503`.
- **Agent Runtime runs reserve more of your cluster.** Each run's pod now gets the CPU and memory of a size tier instead of the `ARCHESTRA_AGENT_RUNTIME_*` resource variables. An Agent that names no tier gets M: 4 CPU and 8Gi requested, 16Gi limit, where v1.4 requested 500m CPU and 1Gi with a 4Gi limit. On a cluster sized for v1.4, new runs can stay `Pending`. Lower the tier sizes under **Settings → Agents → Runtime tiers**, or add nodes.
- **Agent Runtime runs stop sooner.** Runs end after 24 hours (v1.4: 72) and after 60 idle minutes (v1.4: 180). To keep the v1.4 values, set [`ARCHESTRA_AGENT_RUNTIME_DEFAULT_TTL_HOURS=72`](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_DEFAULT_TTL_HOURS) and [`ARCHESTRA_AGENT_RUNTIME_DEFAULT_IDLE_TIMEOUT_MINUTES=180`](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_DEFAULT_IDLE_TIMEOUT_MINUTES).
- **Guardrails no longer waives blocks.** If you used [`ARCHESTRA_OPENAPPA_SOFT_BLOCK_MODE=allow`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_SOFT_BLOCK_MODE) or **Waive the block**, switch **Guardrails mode** to **Observe** under **Settings → Guardrails** after the upgrade.
- **OTLP export is off by default.** v1.4 exported traces and logs to `http://localhost:4318`. Set [`ARCHESTRA_OTEL_EXPORTER_OTLP_ENDPOINT`](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_EXPORTER_OTLP_ENDPOINT) if you collect them.
- **Error reports.** Without an enterprise license, analytics now sends errors to Archestra's Sentry, from the backend and from browsers. Allow egress to `*.ingest.de.sentry.io`, or set [`ARCHESTRA_ANALYTICS=disabled`](/docs/admin/deployment/configuration#ARCHESTRA_ANALYTICS).
- **One port.** The web app, API, and gateways answer on port 3000. Port 9000 still reaches the same server, in the container and on the chart's Service, so existing ingress rules and clients keep working. It is deprecated and v1.6 removes it: move them to 3000 now. Worker pods serve the API and metrics on 3000, and their `prometheus.io/port` annotation changes to `3000`.

## Before You Upgrade

1. Pick the latest v1.5 release from [GitHub Releases](https://github.com/archestra-ai/archestra/releases).
2. If you use read-only Vault, move those credentials (see [Removed in v1.5](#removed-in-v15)), then check that none are left. The count must be `0`:

   ```bash
   PGPASS=$(kubectl get secret archestra-platform-postgresql -n archestra -o jsonpath='{.data.password}' | base64 -d)
   kubectl exec -n archestra archestra-platform-postgresql-0 -- \
     env PGPASSWORD="$PGPASS" psql -U archestra -d archestra_dev -tAc \
     "SELECT count(*) FROM secret WHERE is_byos_vault AND NOT is_vault AND secret <> '{}'::jsonb"
   ```

3. With Helm, update `values.yaml`. See [Helm Values](#helm-values).
4. Update your environment variables. See [Environment Variables](#environment-variables).
5. Update runbooks that run `sh` in the platform pods, and monitoring or network policies that name the container ports `backend` or `frontend`.
6. With Argo CD or Flux, pause auto-sync. It would restart the v1.4 pods you stop during the upgrade.
7. Plan downtime. Nothing serves requests from the moment you stop v1.4 until v1.5 reports ready.

## Upgrade With Helm

These commands assume the release `archestra-platform` in the namespace `archestra`, as in [Helm](/docs/admin/deployment/helm), with the bundled PostgreSQL.

1. Note your web and worker replica counts, then stop v1.4 and wait until its pods are gone:

   ```bash
   kubectl get deployment archestra-platform archestra-platform-worker -n archestra
   kubectl scale deployment archestra-platform archestra-platform-worker -n archestra --replicas=0
   kubectl wait pod -n archestra --for=delete --timeout=5m \
     -l 'app.kubernetes.io/instance=archestra-platform,app.kubernetes.io/component in (web,worker)'
   ```

   v1.4 and v1.5 must not run against the database at the same time: the migration removes a column that v1.4 reads for every credential.

2. Back up the database while nothing writes to it. With an external database, use your own backup instead.

   ```bash
   PGPASS=$(kubectl get secret archestra-platform-postgresql -n archestra -o jsonpath='{.data.password}' | base64 -d)
   kubectl exec -n archestra archestra-platform-postgresql-0 -- \
     env PGPASSWORD="$PGPASS" pg_dump -U archestra -d archestra_dev -Fc > archestra-v1.4.dump
   ```

3. Upgrade the chart. Helm runs the database migrations before it starts v1.5.

   ```bash
   export ARCHESTRA_VERSION="1.5.0" # x-release-please-version
   helm upgrade archestra-platform \
     oci://ghcr.io/archestra-ai/helm-charts/archestra-platform \
     --version "$ARCHESTRA_VERSION" --namespace archestra \
     --values values.yaml --timeout 30m
   ```

   Do not add `--atomic`, `--rollback-on-failure`, or `--reuse-values`. The first two put v1.4 back on a migrated database. The last keeps the v1.4 image tag.

4. Start v1.5 with the replica counts you noted (`1` below), and wait for it:

   ```bash
   kubectl scale deployment archestra-platform archestra-platform-worker -n archestra --replicas=1
   kubectl rollout status deployment archestra-platform -n archestra --timeout=30m
   kubectl rollout status deployment archestra-platform-worker -n archestra --timeout=15m
   ```

   With autoscaling on, scale the web Deployment to your `minReplicas`: the autoscaler does not start it from zero.

5. Sign in, then work through [After You Upgrade](#after-you-upgrade).

If a migration fails, Helm deletes the migration Job and its logs. To keep them, follow the logs from a second terminal during the upgrade: `kubectl logs -n archestra -f job/archestra-platform-migrate`. Never start v1.4 against the migrated database: [roll back](#roll-back) instead.

## Upgrade With Docker

The v1.5 container migrates the database when it starts.

1. Find the container with `docker ps`, stop it, and back up both volumes:

   ```bash
   docker stop --time 120 <container>
   for volume in archestra-postgres-data archestra-app-data; do
     docker run --rm -v "$volume":/data -v "$PWD":/backup alpine \
       tar czf "/backup/$volume-v1.4.tgz" -C /data .
   done
   docker rm <container>
   ```

2. Start v1.5 with the same volumes. Pin the version: `latest` can be a release candidate. Port 3000 serves everything; add `-p 127.0.0.1:9000:9000` only for clients you have not moved yet.

   ```bash
   docker run \
     -p 127.0.0.1:3000:3000 \
     -e ARCHESTRA_QUICKSTART=true \
     -v /var/run/docker.sock:/var/run/docker.sock \
     -v archestra-postgres-data:/var/lib/postgresql/data \
     -v archestra-app-data:/app/data \
     archestra/platform:1.5.0 # x-release-please-version
   ```

3. Open <http://localhost:3000>, sign in, then work through [After You Upgrade](#after-you-upgrade).

## After You Upgrade

1. Under **Settings → Guardrails**, check **Guardrails mode** (see [Behavior Changes](#behavior-changes)) and that **Review summary model** shows your model, or pick one. Then remove [`ARCHESTRA_OPENAPPA_REVIEW_SUMMARY_PROVIDER`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_REVIEW_SUMMARY_PROVIDER) and [`ARCHESTRA_OPENAPPA_REVIEW_SUMMARY_MODEL`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_REVIEW_SUMMARY_MODEL).
2. Under **Settings → Agents**, set the default model and the Agent Runtime tier sizes.
3. Review spend limits.
4. If you used a self-service folder other than `mcp` for Guardrails Git sync, set it in that sync source's setup dialog.

## Helm Values

A v1.4 values file renders with the v1.5 chart, but these keys need changes:

- `archestra.imageTag`: delete it, or set it to the v1.5 version. A values file from `helm show values` pins the v1.4 version.
- `archestra.imageVariant`: the chart runs `archestra/platform:<version>-slim`. If you mirror images, mirror the `-slim` tag. If you pin `archestra.imageTag` to a release before 1.5.0, set this to `""`: those releases have no `-slim` image.
- `archestra.runAsNonRoot`: the web, worker, and migration pods run as UID 10001 by default. Before you upgrade, run `chown -R 10001` on file-storage and diagnostics volumes on NFS or `hostPath`; Kubernetes regroups other volume types for you. On OpenShift, set it to `false` so its restricted SCC assigns the UID. To keep running as root, set it to `false` and set `archestra.podSecurityContext.runAsUser` to `0`.
- `archestra.readOnlyRootFilesystem`: with `archestra.runAsNonRoot`, the root filesystem is read-only. The chart mounts an `emptyDir` at `/tmp`, `/run/archestra`, `/app/data`, and `/home/archestra`. If a custom image or command writes anywhere else, mount a volume there with `archestra.extraVolumes` and `archestra.extraVolumeMounts`, or set this to `false`.
- `vaultSecrets.entrypoint`: no longer runs through a shell. A custom value with shell syntax or a shell script breaks; give the command and its arguments directly.
- `database.cloudSqlProxy.enabled` and `database.alloyDbProxy.enabled`: v1.4 ignored these, v1.5 deploys the proxy. Delete a leftover `true`.

If you manage the Role yourself (`orchestrator.kubernetes.rbac.create: false`), add `list` and `delete` on `persistentvolumeclaims`.

## Environment Variables

Remove these v1.4 variables, or move them to their replacement:

- `READONLY_VAULT` as [`ARCHESTRA_SECRETS_MANAGER`](/docs/admin/deployment/configuration#ARCHESTRA_SECRETS_MANAGER), and `ARCHESTRA_DATABASE_URL_VAULT_REF`: see [Removed in v1.5](#removed-in-v15).
- `ARCHESTRA_AGENT_RUNTIME_CPU_REQUEST`, `ARCHESTRA_AGENT_RUNTIME_MEMORY_REQUEST`, and `ARCHESTRA_AGENT_RUNTIME_MEMORY_LIMIT`: ignored. Size Agent Runtime pods under **Settings → Agents → Runtime tiers**.
- `ARCHESTRA_LLM_PROXY_USAGE_ACCOUNTING_MODE`: ignored; every request is charged to its budgets.
- `ARCHESTRA_CHAT_DEFAULT_PROVIDER` and `ARCHESTRA_CHAT_DEFAULT_MODEL`: removed. Set the default model under **Settings → Agents**.
- `ARCHESTRA_BETA`: removed. If you used it for the M-Files connector, set [`ARCHESTRA_KNOWLEDGE_BASE_MFILES_CONNECTOR_ENABLED=true`](/docs/admin/deployment/configuration#ARCHESTRA_KNOWLEDGE_BASE_MFILES_CONNECTOR_ENABLED).
- `ARCHESTRA_OPENAPPA_SELF_SERVICE_DIRECTORY`: ignored. The folder is set per Git sync source.
- [`ARCHESTRA_OPENAPPA_REVIEW_SUMMARY_PROVIDER`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_REVIEW_SUMMARY_PROVIDER) and [`ARCHESTRA_OPENAPPA_REVIEW_SUMMARY_MODEL`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_REVIEW_SUMMARY_MODEL): deprecated, removed in v1.6. On its first start, v1.5 saves your pair as **Review summary model** under **Settings → Guardrails** when an organization-wide key for that provider serves the model. While they are set, summaries stay on even if the setting is **Off**.
- [`ARCHESTRA_INTERNAL_API_BASE_URL`](/docs/admin/deployment/configuration#ARCHESTRA_INTERNAL_API_BASE_URL): no longer sets the server port. Use [`ARCHESTRA_PORT`](/docs/admin/deployment/configuration#ARCHESTRA_PORT).

## Roll Back

Going back to v1.4 means restoring the backup. A `helm rollback` or image change alone starts v1.4 on a database it cannot read.

1. Stop v1.5 the same way you stopped v1.4. Its connections block the restore.
2. Replace the database with the backup. This drops the tables v1.5 created, so it runs as the PostgreSQL superuser:

   ```bash
   PGSUPER=$(kubectl get secret archestra-platform-postgresql -n archestra -o jsonpath='{.data.postgres-password}' | base64 -d)
   kubectl exec -i -n archestra archestra-platform-postgresql-0 -- \
     env PGPASSWORD="$PGSUPER" pg_restore -U postgres -d postgres --clean --if-exists --create < archestra-v1.4.dump
   ```

3. Run `helm rollback archestra-platform <v1.4 revision> -n archestra`, then scale the web and worker Deployments back up. `helm history archestra-platform -n archestra` lists the revisions.

With Docker, stop and remove the v1.5 container, replace both volumes with the archives, and start your v1.4 image with the `docker run` command you used before:

```bash
for volume in archestra-postgres-data archestra-app-data; do
  docker volume rm "$volume"
  docker run --rm -v "$volume":/data -v "$PWD":/backup alpine \
    tar xzf "/backup/$volume-v1.4.tgz" -C /data
done
```
