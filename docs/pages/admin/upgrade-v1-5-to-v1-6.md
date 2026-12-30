---
title: Upgrade from v1.5 to v1.6
description: What v1.6 changes for your deployment, and the exact steps to upgrade from v1.5 with Helm or Docker
order: 12
draft: true
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

<!-- Draft: add each change an operator must act on as it lands on main. Finish the page at the release/1.6 cut (see the archestra-upgrade-guide skill). -->

Take a backup first; it is your only way back to v1.5.

## What Changes for Your Deployment

Skip any item for a feature you do not use.

### Removed

Code sandboxes and Agent Runtime now run as plain pods, without Dagger or the Agent Sandbox controller, so they need far less memory and nothing extra installed in your cluster.

- **Dagger engines.** Each [code sandbox](/docs/agents#code-sandbox) runs as an unprivileged pod. On first start, v1.6 deletes every Dagger engine it created, with its config and its cache volume. Each sandbox replays its history once, on its next command, so that first command is slower.
- **External Dagger engine** (`ARCHESTRA_CODE_RUNTIME_DAGGER_RUNNER_HOST`, `archestra.codeRuntime.dagger.runnerHost`). The chart refuses to render while either is set. Remove them, and shut down your engine after the upgrade.
- **Agent Sandbox controller.** [Agent Runtime](/docs/agents/runtime) no longer uses it. Runs started on v1.5 end at the upgrade; let them finish first. After the upgrade, uninstall the controller and its CRDs; see [After You Upgrade](#after-you-upgrade).

- **Tools in the maintained Agent images.** The catalog images (Claude Code, Codex, OpenCode and the others) no longer include Rust, PostgreSQL, Playwright with Chromium, shot-scraper, FFmpeg or Nitpicker. That makes them about half the size, so a run's first start on a node waits far less for the image. An Agent that needs one of these tools can install it under its home directory, which persists with the workspace, or run an image [built on the maintained one](/docs/agents/runtime/custom-images#add-a-toolchain).

- **Team member roles.** A team no longer has Admin and Member roles. Who can edit or delete a team is set in its [**Permissions** tab](/docs/admin/access-control#team-roles). The upgrade gives each former team admin **Can edit** on that team, so they keep what they could do. The API endpoint that changed a team member's role and the `update_team_member_role` tool are gone, and the `role` field is gone from team members and Team Sync group links; requests that still send it are accepted and the field is ignored. A Team Sync group linked as Admin now only adds members: give those people access in the team's **Permissions** tab.

### Renamed

- **Code sandbox settings:** `ARCHESTRA_DAGGER_RUNTIME_*` settings are now `ARCHESTRA_CODE_RUNTIME_*`, and `archestra.orchestrator.kubernetes.daggerRuntimeNamespace` is now `codeRuntimeNamespace`. v1.6 ignores the old variables and the chart refuses the old value. See [Helm Values](#helm-values) and [Environment Variables](#environment-variables).

### Behavior

- **Code sandbox pods** are unprivileged, so their namespace can enforce the `baseline` Pod Security level instead of `privileged`. Each namespace that runs sandboxes gets a snapshot store with a 20 GiB `ReadWriteOnce` volume ([`ARCHESTRA_CODE_RUNTIME_SNAPSHOT_STORAGE_SIZE`](/docs/admin/deployment/configuration#ARCHESTRA_CODE_RUNTIME_SNAPSHOT_STORAGE_SIZE)); make sure the cluster can provision it.
- **No `kubectl` in the `-slim` image.** Run cluster commands from outside the platform pods.
- **File storage moved to Settings → Files.** Pick the database or a [blob provider](/docs/admin/blob-providers#file-storage) for uploaded, knowledge base, and room files. **Chat File Uploads** moved there from Settings → Agents.
  - If you set [`ARCHESTRA_FILE_STORAGE_PROVIDER`](/docs/admin/deployment/configuration#ARCHESTRA_FILE_STORAGE_PROVIDER) (or `archestra.fileStorage` in Helm), v1.6 adds and selects a **File storage (from environment)** provider with the same destination. Existing files stay put; new knowledge base and room files go there too.
  - During the rollout, v1.5 pods can't open files uploaded through v1.6 pods.
- **Google Drive permissions.** Sign-in now asks Google only for the scopes listed in the Google Drive MCP server's catalog entry. Keep `https://www.googleapis.com/auth/drive.readonly` and `https://www.googleapis.com/auth/drive.file` there; an entry that lists none needs them added.
- **Google Drive battery.** It now asks Google itself who can open a file, so it needs the [code sandbox](/docs/agents#code-sandbox) and network access to Google. Each person connects their own Google account. If a service account key is bound to `APPA_PROVIDER_GOOGLE_WORKSPACE_DIRECTORY`, the battery checks everyone's files with that key instead of each person's own account. Give the service account domain-wide delegation with the `https://www.googleapis.com/auth/drive.readonly` scope before you upgrade. Without it, the key sees only files shared with its address, and agents can't save private data to other files. Agents can save private data to a new file, because Google keeps a new file private to its owner. The battery does not see if your Google Workspace administrator opens each new file to the whole company.
- **Text from outside your company in Google files.** After an agent reads a file that somebody outside your company can change, or the cells of any Google Sheet, each change to a file waits for an approval. A form writes the answers of strangers into a sheet, and such text can tell an agent what to do. Agents can take the numbers and dates of a sheet without its text, and then need no approval. If your sheets hold no text from people outside the company, [turn this off for the Sheets server](/docs/agents/guardrails/batteries/google-workspace#change-what-the-battery-decides). Text from another source that is not trusted, such as a web page, no longer goes into a person's own Google files without an approval.
- **Formulas and pictures from the web in Google files.** A change that makes Google open a web address needs public data: a formula such as `=IMAGE(…)` or `=IMPORTDATA(…)`, or a picture that a document or a slide names by its address. After an agent reads private data, such a change waits for an approval.
- **Sharing, access requests and the trash on Google Drive.** Agents can now share a file, ask for access to one, and move one to the trash on Google's Drive server. Each waits for a person. They were blocked before. If nobody should approve them, block `share_file`, `request_access` and `trash_file` in your policy.
- **Google Docs, Sheets and Slides.** The Google Workspace battery now also covers Google's Docs, Sheets and Slides MCP servers, next to Drive. Attach it to each server you use. In each server's catalog entry, list its own scope (`https://www.googleapis.com/auth/documents`, `https://www.googleapis.com/auth/spreadsheets` or `https://www.googleapis.com/auth/presentations`) and `https://www.googleapis.com/auth/drive.readonly`, which the battery uses to see who can open a file. Each person connects their Google account to each server. With more than one server, bind a service account key to `APPA_PROVIDER_GOOGLE_WORKSPACE_DIRECTORY`: changes to files that other people can open need it.
- **Agent Runtime credential sidecar.** Every run pod also starts `runtime-egress`, which holds the run's Archestra credentials so the agent container doesn't. It needs Kubernetes 1.29 or later (the chart refuses older versions), and comes from the registry and tag of the maintained Agent images ([`ARCHESTRA_AGENT_RUNTIME_EGRESS_IMAGE`](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_EGRESS_IMAGE)): if you mirror those images, mirror it too. If you pin [`ARCHESTRA_AGENT_RUNTIME_IMAGE_TAG`](/docs/admin/deployment/configuration#ARCHESTRA_AGENT_RUNTIME_IMAGE_TAG) to a v1.5 tag, pin a v1.6 tag instead: v1.5 has no sidecar image. A custom image must send credentials only in authentication headers, to the URLs it is given; see [Custom Images](/docs/agents/runtime/custom-images).
- **The Google Workspace battery follows your policy like every battery.** Archestra no longer changes its rules, so check a policy that uses it:
  - A `hint` no longer changes a Google check. If yours has a line that starts with `label`, `new files:` or `spreadsheets:`, the policy still loads, but the line has no effect. The battery does not follow sensitivity labels: agents can read a file that such a line blocked. Limit who can open it in Google before you upgrade.
  - Observe mode, and the settings that approve calls without a person, now cover Google calls too. To keep a tool out of them, repeat its rule in your policy with the tag `enforced`.
  - Your policy can now replace any of the battery's rules and annotators. See [Change What the Battery Decides](/docs/agents/guardrails/batteries/google-workspace#change-what-the-battery-decides).
- **Google Workspace tags in `except_tags`.** The battery's rules no longer have the tag `google-workspace-text`, and a policy with an authority that lists it in `except_tags` is refused. Remove it before you upgrade. To keep Google calls out of an authority's reach, list `google-workspace`, or the tag of one server: `google-drive`, `google-docs`, `google-sheets` or `google-slides`.
- **GitHub and GitLab credentials stay in the sidecar.** Agent runs and MCP servers that use a GitHub App, GitHub user, or GitLab credential now get a placeholder, and their HTTPS goes through `HTTPS_PROXY`. When the platform starts, those MCP servers restart once with `runtime-egress` next to them, so the Kubernetes 1.29 requirement and the image mirroring above apply to them too. A tool that ignores `HTTPS_PROXY` or pins certificates gets a 401 from GitHub. A GitHub Enterprise or GitLab server with a private CA needs that CA in the platform's `NODE_EXTRA_CA_CERTS`. See [Limit Where a Credential Goes](/docs/admin/credentials#allowed-hosts).
- **No exec into the credential sidecar.** On Kubernetes 1.30 or later the chart adds a cluster-scoped `ValidatingAdmissionPolicy` and binding that keep everyone but the platform out of `runtime-egress`. The installer and any GitOps project must be allowed to create them, or set `archestra.orchestrator.kubernetes.egressSidecarAccessPolicy.enabled: false`. See [Keep People Out of the Credential Sidecar](/docs/admin/deployment/helm#keep-people-out-of-the-credential-sidecar).
- **Model pool members on Azure AI Foundry.** A [model pool](/docs/llm-proxy/model-pools) no longer accepts a new member whose model isn't one of the key's deployments, when the key's URL has no `/v1` and names no deployment. This applies to the UI, the API, Terraform, and the `create_model_pool` and `update_model_pool` tools. Members a pool already has keep saving. If a deployment you just created is refused, refresh the models under **LLM → Model providers** and save again.
- **RBAC.** With the default `archestra.orchestrator.kubernetes.rbac.create: true`, the chart updates the platform's Role for you. If you manage the Role yourself, add `create` on `persistentvolumeclaims` and `update` on `configmaps/finalizers` before you upgrade.

## Before You Upgrade

1. Let Agent Runtime runs finish. Runs still going at the upgrade end.
2. Update [Helm Values](#helm-values) and [Environment Variables](#environment-variables).

## Upgrade With Helm

<!-- Finish at the cut: the stop, the backup, the upgrade and the start, as in upgrade-v1-4-to-v1-5.md on release/1.5. -->

## Upgrade With Docker

<!-- Finish at the cut: as in upgrade-v1-4-to-v1-5.md on release/1.5. -->

## After You Upgrade

1. Start a run with a dedicated runtime and a [`run_command`](/docs/reference/archestra-mcp-server#run_command) in chat, and check both succeed.
2. Uninstall the Agent Sandbox controller and its CRDs, which deletes what is left of runs started on v1.5:

   ```bash
   kubectl delete -f https://github.com/kubernetes-sigs/agent-sandbox/releases/download/v1.0.1/sandbox-with-extensions.yaml --ignore-not-found
   ```

3. If you set `ARCHESTRA_FILE_STORAGE_*` variables, open **Settings → Files** and check that **File Storage** shows **File storage (from environment)**, then open a file uploaded before the upgrade.

## Helm Values

- Check `archestra.database.connectionBudget` against your peak pod count. Helm now includes the Guardrails pool, whose default rises from 4 to 12 connections per pod. To keep your current query capacity, add 12 connections per peak pod to the old budget when using the default Guardrails limit. Check that PostgreSQL can accept the larger budget before upgrading. See [Connection Capacity](/docs/admin/deployment/database#connection-capacity).

- `archestra.orchestrator.kubernetes.daggerRuntimeNamespace`: rename it to `codeRuntimeNamespace`.
- `archestra.codeRuntime.dagger.runnerHost`: delete it.
- `archestra.terminationGracePeriodSeconds`: if you set it, add 30 seconds. A stopping web pod now keeps serving for `archestra.shutdown.preStopSeconds` (default `30`) so load balancers stop routing to it first, and the chart refuses a value that does not cover the delay. Leave it `null` and the chart sizes it for you. See [Let Active Requests Finish](/docs/admin/deployment/helm#let-active-requests-finish).

## Environment Variables

Rename these:

- `ARCHESTRA_DAGGER_RUNTIME_K8S_NAMESPACE`: [`ARCHESTRA_CODE_RUNTIME_K8S_NAMESPACE`](/docs/admin/deployment/configuration#ARCHESTRA_CODE_RUNTIME_K8S_NAMESPACE).
- `ARCHESTRA_DAGGER_RUNTIME_ENGINE_ADDITIONAL_DENIED_CIDRS`: [`ARCHESTRA_CODE_RUNTIME_ADDITIONAL_DENIED_CIDRS`](/docs/admin/deployment/configuration#ARCHESTRA_CODE_RUNTIME_ADDITIONAL_DENIED_CIDRS).
- `ARCHESTRA_DAGGER_RUNTIME_ENGINE_NODE_SELECTOR`: [`ARCHESTRA_CODE_RUNTIME_NODE_SELECTOR`](/docs/admin/deployment/configuration#ARCHESTRA_CODE_RUNTIME_NODE_SELECTOR).
- `ARCHESTRA_DAGGER_RUNTIME_MAX_CONCURRENT` and `_MAX_QUEUE_LENGTH`: [`ARCHESTRA_CODE_RUNTIME_MAX_CONCURRENT`](/docs/admin/deployment/configuration#ARCHESTRA_CODE_RUNTIME_MAX_CONCURRENT) and [`ARCHESTRA_CODE_RUNTIME_MAX_QUEUE_LENGTH`](/docs/admin/deployment/configuration#ARCHESTRA_CODE_RUNTIME_MAX_QUEUE_LENGTH).

Remove these; v1.6 ignores them:

- `ARCHESTRA_CODE_RUNTIME_DAGGER_RUNNER_HOST`.
- `ARCHESTRA_DAGGER_RUNTIME_IMAGE` and `ARCHESTRA_CODE_RUNTIME_BASE_PREBUILT`. To pull the sandbox image from your own registry, set [`ARCHESTRA_CODE_RUNTIME_IMAGE`](/docs/admin/deployment/configuration#ARCHESTRA_CODE_RUNTIME_IMAGE) to a copy of `ghcr.io/archestra-ai/sandbox-base`.
- `ARCHESTRA_DAGGER_RUNTIME_ENGINE_CPU_REQUEST`, `_MEMORY_REQUEST`, `_MEMORY_LIMIT`, `_CACHE_STORAGE`, and `_SANDBOX_MEMORY_MAX`. Size sandbox pods with [`ARCHESTRA_CODE_RUNTIME_CPU_REQUEST`](/docs/admin/deployment/configuration#ARCHESTRA_CODE_RUNTIME_CPU_REQUEST) and [`ARCHESTRA_CODE_RUNTIME_MEMORY_REQUEST`](/docs/admin/deployment/configuration#ARCHESTRA_CODE_RUNTIME_MEMORY_REQUEST).
- `ARCHESTRA_DAGGER_RUNTIME_CLI_BIN` and `ARCHESTRA_CODE_RUNTIME_DAGGER_CLI_BIN`.

Deprecated; v1.7 removes them:

- [`ARCHESTRA_FILE_STORAGE_PROVIDER`](/docs/admin/deployment/configuration#ARCHESTRA_FILE_STORAGE_PROVIDER), [`ARCHESTRA_FILE_STORAGE_FILESYSTEM_ROOT`](/docs/admin/deployment/configuration#ARCHESTRA_FILE_STORAGE_FILESYSTEM_ROOT), and every `ARCHESTRA_FILE_STORAGE_S3_*` variable. Remove them once **Settings → Files → File Storage** shows the blob provider created from them. Keep `archestra.fileStorage` in your Helm values: it mounts the volume. Filesystem blob providers use the volume at `/data/archestra_results`; while [`ARCHESTRA_FILE_STORAGE_FILESYSTEM_ROOT`](/docs/admin/deployment/configuration#ARCHESTRA_FILE_STORAGE_FILESYSTEM_ROOT) is set, they use its directory instead. If it names another path, or `archestra.fileStorage.filesystem.mountPath` does, make that same directory available at `/data/archestra_results` in every web and worker pod before you remove it (for a directory inside a volume, mount it with `subPath`). Startup logs a warning naming both paths while they differ.
- `ARCHESTRA_AGENT_RUNTIME_K8S_NAMESPACE`, `ARCHESTRA_AGENT_RUNTIME_NODE_SELECTOR`, `ARCHESTRA_AGENT_RUNTIME_PRIVILEGED_NODE_SELECTOR`, and `ARCHESTRA_AGENT_RUNTIME_RUNTIME_CLASS_NAME` (Helm `archestra.orchestrator.kubernetes.agentRuntimeNamespace` for the first). Where agent runs go is now a setting: **Settings → Environments → Kubernetes defaults**. At the first start, v1.6 copies the variables into it, so runs stay where they were: the namespace as it is, and the selectors and RuntimeClass as [node pools](/docs/admin/environments#node-pools) named `agent-runtime` and `agent-runtime-privileged`. After that the setting decides, and changing a variable changes nothing. Before v1.7:
  1. Add the namespace to `archestra.orchestrator.kubernetes.rbac.environmentNamespaces` ([`ARCHESTRA_ORCHESTRATOR_ENVIRONMENT_NAMESPACES`](/docs/admin/deployment/configuration#ARCHESTRA_ORCHESTRATOR_ENVIRONMENT_NAMESPACES)).
  2. Declare the two pools, with the same node selector and RuntimeClass, in `archestra.orchestrator.kubernetes.nodePools` ([`ARCHESTRA_ORCHESTRATOR_NODE_POOLS`](/docs/admin/deployment/configuration#ARCHESTRA_ORCHESTRATOR_NODE_POOLS)). Give the privileged one, or `agent-runtime` if it also takes privileged runs, `allowPrivileged: true`.
  3. Remove the variables.

## Roll Back

Rolling back means restoring the backup. v1.5 creates its Dagger engines again at startup; reinstall the Agent Sandbox controller first if you removed it.
