---
title: Credentials
description: Save and share credentials across integrations
order: 5
---

<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Save a credential once and reuse it in agents, MCP servers, skills, and Knowledge connectors. Each integration can use your personal account or an organization identity.

## Add a Credential

1. Open **Settings → Credentials**, or **Personal Settings → Credentials** if Settings is unavailable.
2. Click **Add credential**, name it, and choose its type and ownership.
3. Save its definition, then **Connect** the value. GitHub user credentials open GitHub authorization; other types ask for the secret or private key.
4. Confirm the credential shows **Connected** before binding it to a resource.

For an existing credential, use **Connect** on its row. Connecting from a conversation setup link does not retry the message; send it again after setup finishes.

<span id="ownership"></span>

## Choose the Identity

| Ownership | Who acts downstream |
| --- | --- |
| Each user | The person running a coding agent, or the owner of a personal MCP installation. Each person connects their own value. |
| The organization | One shared identity, including unattended skill, plugin, and Knowledge syncs. |

A personal value cannot serve an organization MCP installation. Running a coding agent with an organization credential requires [`organizationSettings:update`](/docs/reference/permissions#organizationSettings:update); service accounts instead need use access to the credential.

## Credential Types

| Type | Use it for |
| --- | --- |
| Custom secret | A token or other single value expected by the integration. |
| GitHub App | Organization repository access within the App's installed permissions. Integrations receive installation tokens, never its private key. |
| GitHub user credential | A person's access through an organization App, limited by both the person and App's permissions. |
| GitLab token | [Private repository imports](/docs/agents/skills/importing#private-repositories), plugins, and [Git sync](/docs/agents/guardrails/git-sync), on gitlab.com or self-managed GitLab. |
| SSH key | `git` and `ssh` from agents and MCP servers, such as a deploy key. See [SSH Keys](#ssh-keys). |

For a GitHub App, supply its API URL, app ID, installation ID, and private key. Personal GitHub authorization also requires its OAuth client ID and secret, the callback `<frontend URL>/settings/credentials/github/callback`, expiring user tokens, and writable secret storage. Use separate definitions for personal and organization identities.

<span id="allowed-hosts"></span>

## Limit Where a Credential Goes

Set **Allowed hosts** and agents and MCP servers get a placeholder instead of the credential's value. A sidecar in their pod puts the real value in only on HTTPS requests to those hosts, so a leaked token is useless anywhere else.

- Enter one host per line, such as `api.openai.com`. `*.example.com` matches any name under `example.com`.
- The value is sent only in `Authorization`, `x-api-key`, `api-key`, `x-goog-api-key` or `private-token`.
- GitHub App, GitHub user and GitLab credentials are always limited to their service's hosts.
- Leave it empty to give workloads the real value.
- A change applies to the next agent run, and to an MCP server when it or the platform restarts.

It covers HTTPS on port 443 through `HTTPS_PROXY`, which Archestra sets. It doesn't cover database passwords, AWS keys, or values typed into an MCP installation. A client that skips the proxy or pins certificates gets an authentication error from the service, never the real value. For a private CA or TLS inspection, add the CA to the platform's `NODE_EXTRA_CA_CERTS`.

[Network egress policies](/docs/admin/environments#network-egress-policies) decide where a workload can connect; allowed hosts decide where its credentials can go.

## SSH Keys

Choose the type **SSH key** and connect a private key without a passphrase: Ed25519, ECDSA, or RSA of at least 2048 bits. The key stays in the sidecar, which acts as the SSH agent, so `git` and `ssh` work as usual and the workload can't read or copy it.

- The variable you bind holds the **public** key. With one key, ignore it. With several, save it to a file and pass that to `ssh -i` with `-o IdentitiesOnly=yes`, so each host gets the right key.
- The key signs in to SSH servers and nothing else: it can't sign commits or files. While it runs, the workload can sign in with it to any SSH server it can reach.
- When a run also has a GitHub token, the built-in agent images send `github.com` SSH URLs over HTTPS with that token. To use a deploy key instead, name the host differently: `ssh -o Hostname=github.com -o HostKeyAlias=github.com`, with a URL such as `ssh://git@github-deploy/org/repo.git`.
- Unattended runs can't confirm a new server's host key. Put it in a `known_hosts` file in the image or the repository.
- The image needs an OpenSSH client, and the environment's [egress policy](/docs/admin/environments#network-egress-policies) must allow the server's SSH port.

<span id="who-can-manage-a-credential"></span>

## Share a Credential

Open **Edit → Permissions** on its row. **Can use** lets someone connect their personal value and bind the credential; **Can edit** also lets them change an organization value. **Full access** includes deletion and sharing. See [Access Control](/docs/admin/access-control#share-a-resource).

Anyone who can use a coding agent can also connect their own value for a credential the agent asks each person for, without access to the credential itself. Share the agent, and its users can connect what it needs. They cannot see the credential, bind it elsewhere, or set its organization value.

Adding a shared or organization credential requires [`credential:create`](/docs/reference/permissions#credential:create). Review its permissions after creation: shared credentials can start available to everyone at **Can use**.

<span id="using-credentials"></span>

## Use a Credential

In a coding agent or MCP server's environment editor, choose **Add credential**, pick the credential, and enter the variable name the runtime expects. The same credential can supply `GITHUB_TOKEN` in one resource and `GH_TOKEN` in another. Binding requires **Can use**.

The same dialog can create a credential, paste its organization value, or connect your GitHub account, without leaving the form.

For repository integrations, follow [Skills](/docs/agents/skills/importing#private-repositories), [Plugins](/docs/agents/plugins), or [GitHub Knowledge](/docs/knowledge/connectors/github). Knowledge connectors require an organization credential.

<span id="rotation-and-disconnection"></span>

<span id="token-refresh"></span>

## Replace or Disconnect a Value

Replacing a value updates future resolutions. Restart static-secret MCP processes or start a new coding agent run to pick it up.

Expiring GitHub credentials renew automatically while authorization remains valid. MCP servers drain active calls and restart; coding agent workspaces keep running. Custom images must follow the [credential refresh contract](https://github.com/archestra-ai/archestra/blob/main/platform/docker_images/agent/runtime-contract.md). Expired or revoked authorization requires reconnecting, and failed calls are not replayed.

**Disconnect** removes the value but keeps its definition. Deleting a definition is blocked while resources reference it.

<span id="database-storage"></span><span id="hashicorp-vault"></span><span id="secret-storage-paths"></span><span id="secrets-management"></span>

## Secrets Storage

Values are encrypted in PostgreSQL by default. Operators configure Vault storage and encryption-key rotation in [Secret Storage](/docs/admin/deployment/secret-storage). [Secret Rotation](/docs/admin/deployment/secret-rotation) covers every other secret.



<span id="key-rotation"></span>


<span id="upgrading"></span>
<span id="vault-authentication"></span>
<span id="use-case-one-github-credential-across-integrations"></span>
