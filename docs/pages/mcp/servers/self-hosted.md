---
title: Self-Hosted Servers
description: Run MCP server processes in Kubernetes or Docker and manage their runtime
order: 4
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Run any MCP server for your whole team, even one built to run on a laptop. Many MCP servers only run as a local process, from npm, PyPI, or a Docker image. Archestra runs them in your Kubernetes cluster and shares them like any remote server.

- It deploys and restarts them. Each install gets its own pod.
- It holds their secrets. Credentials go into the pod, not into anyone's config file.
- It shows their logs. Container logs are on the server's page. Each tool call is in [Logs](/docs/insights/logs).
- It keeps them on your network. The [environment](/docs/admin/environments) limits which hosts a server can reach.

## Set Up the Cluster

With the quickstart or the Helm chart, there is nothing to set up. Go straight to [adding a self-hosted server](/docs/mcp/servers/adding#self-hosted-servers).

- **[Quickstart](/docs/get-started#run-archestra):** Archestra runs its own small Kubernetes cluster inside Docker. That is why the command mounts the Docker socket.
- **[Helm chart](/docs/admin/deployment/helm#install):** Archestra runs servers in the cluster it is installed in. The chart creates the service account and permissions it needs.
- **Anything else:** mount a kubeconfig for the target cluster, and set [`ARCHESTRA_ORCHESTRATOR_KUBECONFIG`](/docs/admin/deployment/configuration#ARCHESTRA_ORCHESTRATOR_KUBECONFIG) to its path.
- **No Kubernetes:** [run the servers on Docker](#run-on-docker-without-kubernetes).

## Run on Docker without Kubernetes

You have one machine with Docker on it, and a cluster is more than you need. Set [`ARCHESTRA_ORCHESTRATOR_BACKEND=docker`](/docs/admin/deployment/configuration#ARCHESTRA_ORCHESTRATOR_BACKEND), and each server runs as a plain container next to Archestra. For a shared production instance, use [Helm](/docs/admin/deployment/helm).

> **Use this only on a machine where you trust every Archestra admin.** Archestra needs the Docker socket, and whoever controls the socket is effectively root on the host. Unless you [block their egress](/docs/admin/environments#egress-on-docker), servers can also reach your internal network and, on a cloud machine, the metadata service that can hand out its credentials.

```bash
docker run -d --name archestra --restart unless-stopped \
  -p 127.0.0.1:3000:3000 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v archestra-postgres-data:/var/lib/postgresql/data \
  -v archestra-app-data:/app/data \
  -e ARCHESTRA_ORCHESTRATOR_BACKEND=docker \
  archestra/platform
```

Open `http://localhost:3000` and [add a server](/docs/mcp/servers/adding#self-hosted-servers). Containers come back after a restart of Docker or Archestra. You need Docker 25 or newer.

- **Leave out [`ARCHESTRA_QUICKSTART`](/docs/admin/deployment/configuration#ARCHESTRA_QUICKSTART).** It starts a Kubernetes cluster, so Archestra refuses to start with both.
- **The `-slim` image** has no database and does not run as root. Set [`ARCHESTRA_DATABASE_URL`](/docs/admin/deployment/configuration#ARCHESTRA_DATABASE_URL), and give it the socket's group: `--group-add "$(stat -c %g /var/run/docker.sock)"`.
- **Moving from Kubernetes:** Archestra does not move servers. With a new database, install them again. With the same database, it starts them on Docker from their saved settings, but data in their volumes stays behind, and you remove the old Deployments yourself.

### What Docker Does Not Do

Some features need Kubernetes. Archestra hides them. If a server already uses one, it does not start, and a message names the setting to remove.

| Not available | Instead |
| --- | --- |
| [Agent Runtime](/docs/agents/runtime), [code sandbox](/docs/agents#code-sandbox), Perforce permission sync, the built-in SRE agent | Use Kubernetes. |
| Variables from existing Secrets or ConfigMaps | Set variables and secret files on the server itself. |
| Custom deployment YAML (including volume mounts), service accounts, namespaces, node pools, node ports | Remove them, or stay on Kubernetes if the server needs them. |
| Existing image pull secrets | Save the registry's address, username, and password on the server. |
| An egress **Allowlist** | Choose **Block all** or **Any address** in the [environment](/docs/admin/environments#egress-on-docker). |
| SSH keys and credentials limited to certain hosts: those with [allowed hosts](/docs/admin/credentials#allowed-hosts), and those whose provider sets the hosts, like GitHub | Use a credential without hosts, only for a server you trust with it. The server sees its value. |
| Idle hibernation | Servers keep running. |

## Change How It Runs

Pull from a private registry, add memory, or mount a volume, from the server's Edit page. Most servers need none of it.

- **Private image:** add an image pull secret, or the registry's credentials.
- **Image pull policy:** `:latest` and untagged images pull on every restart, so a restart runs the newest push. Pinned tags reuse the node's copy, so pods start while the registry is down. Override either per server.
- **CPU and memory:** choose a **Runtime tier** under **Resources**, from the MCP-specific tiers managed in **Settings → MCP**. Choose **Deployment defaults** to use the MCP deployment settings. You need **Full access + deploy** on the server; see [Granular Access Control](/docs/admin/access-control#granular-access-control).
- **Custom deployment:** edit the **K8s YAML** tab for volumes or node rules. When custom YAML is saved, configure resources there instead. Server pods run under the container runtime's default seccomp profile; to use another, set `spec.template.spec.securityContext.seccompProfile` in the YAML.
- **Platform credentials stay out:** a server cannot run as the Archestra platform's service account, or read a Secret or volume claim the platform pod uses. Saving such a setting fails, and so does starting a server that already has one. To give a server a value the platform also uses, such as a provider key, put it in a Secret of the server's own.
- **Who can change it:** the image, command, URL, and authentication take [`mcpRegistry:create`](/docs/reference/permissions#mcpRegistry:create) or **Full access + deploy**. Everyone else edits only the name, icon, description, and labels.
- A credential on each call, such as the caller's [identity provider token](/docs/mcp/authentication/idp-token-exchange): set **Transport** to **streamable-http**. A **stdio** server gets credentials only at start.

- **Credentials stay out of the server:** a saved credential with [allowed hosts](/docs/admin/credentials#allowed-hosts), and every GitHub and GitLab credential, reaches the server as a placeholder. A sidecar in the pod adds the real value only to HTTPS requests to those hosts, so **Shell** and the server's own Secret show only the placeholder. The server's image must use `HTTPS_PROXY` and the CA variables Archestra sets. An [SSH key](/docs/admin/credentials#ssh-keys) stays in the sidecar too.

Resource changes take effect on the next install or reinstall. For existing installs, follow the save confirmation to restart the shared server or mark individual installs for reinstallation.

<span id="logs-and-recovery"></span>

## Debug a Server

Find the symptom, then open the server in MCP Registry to fix it. Its **Logs**, **Inspector**, and **Shell** tabs show what the pod is doing.

| You see | Do this |
| --- | --- |
| **Failed to start** | Open **Logs**. After a crash, it shows the last run's output. Most often a variable is missing, or the command or arguments are wrong. Fix them under **Edit**. |
| **Starting**, for minutes | The image does not pull, or the cluster has no room. Archestra keeps trying. Check the image name and the pull secret. |
| Wrong or missing tools | Open **Inspector**, click **Refresh Tools**, and call one tool to test it. |
| An old version after you pushed a new image to the same tag | Open **⋯** and click **Restart pods with a fresh image**. Set **Image pull policy** to **Always** so later restarts pull it too. |
| None of these | Open **Shell** for a terminal inside the pod. It takes [`mcpServerInstallation:update`](/docs/reference/permissions#mcpServerInstallation:update). |

<span id="idle-hibernation"></span>

## Idle Hibernation

Servers nobody uses sleep, so they free their share of the cluster. The next tool call wakes them. Turn it on in **Settings → MCP**.

:::enterprise idle hibernation:::

A server sleeps after 30 minutes with no calls. To change that, set [`ARCHESTRA_ORCHESTRATOR_MCP_IDLE_HIBERNATION_SECONDS`](/docs/admin/deployment/configuration#ARCHESTRA_ORCHESTRATOR_MCP_IDLE_HIBERNATION_SECONDS).

- **The waking call waits** for the pod to start. When the cluster is full, it waits longer. Add an autoscaler or spare capacity.
- To keep a server awake, set **Idle hibernation** to **Never hibernate this server**.
- **Tools stay listed** while a server sleeps. Its resources and prompts do not.
