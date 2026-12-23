---
title: Google Workspace Battery
sidebarTitle: Google Workspace
description: Keep what agents read in Google Drive among the people who can already open it
order: 1
beta: "Policy syntax and behavior may change as OpenAPPA evolves."
enterprise: "Guardrails"
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

This battery checks tool calls for Google's Drive MCP with permissions and file sharing settings from your Google Workspace. It doesn't cover Google's separate Docs, Sheets, and Slides MCPs.

Requires the [code sandbox](/docs/admin/deployment/configuration#code-sandbox) with outbound access to `*.googleapis.com`.

## 1. Create a Google OAuth Client

In your Google Cloud project, enable `drive.googleapis.com`, `docs.googleapis.com`, and `admin.googleapis.com`. Also enable the Drive MCP API:

```bash
gcloud services enable drive.googleapis.com docs.googleapis.com admin.googleapis.com \
  drivemcp.googleapis.com
```

In Google Cloud Console, go to **Google Auth Platform → Audience** and set the app to **Internal**. Then go to **Google Auth Platform → Clients** and create a **Web application** OAuth client. You will need the client ID and client secret in the following step.

## 2. Add the Google Drive MCP Server to Archestra

Add the Google Drive MCP in the **MCP Registry**. Fill in the Google OAuth client ID and client secret from the previous step, and register the redirect URI from the form in your Google OAuth client. It needs these OAuth scopes:

> **Google Drive** — [setup guide](https://developers.google.com/workspace/drive/api/guides/configure-mcp-server#configure-consent-screen)
> - `https://www.googleapis.com/auth/drive.readonly`
> - `https://www.googleapis.com/auth/drive.file`

<span id="service-account-key"></span>

## 3. Create a Service Account Key

The battery needs a service account to check permissions, sharing, and group memberships workspace-wide.

1. In Google Cloud Console, go to **IAM and admin → Service accounts**. Create a service account with no project roles and [create a JSON private key](https://docs.cloud.google.com/iam/docs/keys-create-delete) under **Keys**.

   ![Creating a service account in Google Cloud Console with optional permissions and principals skipped](/docs/google-workspace-create-service-account.webp)

   ![Creating a JSON private key for the service account in Google Cloud Console](/docs/google-workspace-service-account-key.webp)

2. As a super administrator, go to **Google Admin Console → Security → Access and data control → API controls → Manage Domain Wide Delegation**. Add the service account's client ID with these scopes:

   ```text
   https://www.googleapis.com/auth/drive.readonly,
   https://www.googleapis.com/auth/admin.directory.user.readonly,
   https://www.googleapis.com/auth/admin.directory.group.member.readonly
   ```

   In the JSON key, add `"subject"` with the email of a Workspace administrator, for example `"subject": "admin@your-company.com"`.

   Google can take up to 24 hours to apply the delegation.

3. Back in Archestra, go to **Settings → Credentials**, add a **Custom secret** with **Provided by** set to **Organization**, and connect it with the full JSON key.

   ![The Add credential dialog in Archestra Settings → Credentials with Custom secret and Organization selected](/docs/automated_screenshots/agents-guardrails-batteries-google-workspace_add-credential.webp)

## 4. Attach the Google Workspace Battery

In **Guardrails → Batteries**, open **google-workspace**, attach it to the Google Drive MCP server, select your saved credential under **Google service account key**, and save.

![The google-workspace battery dialog showing server attachment and the Google service account key selector](/docs/automated_screenshots/agents-guardrails-batteries-google-workspace_configure.webp)

## 5. Each User Connects Their Google Account

Users [install the Google Drive MCP server](/docs/mcp/servers/installing) from **MCP Registry** and sign in with their personal Google account.

![The Install Server dialog for Google Drive with Connection owner set to Personal](/docs/automated_screenshots/agents-guardrails-batteries-google-workspace_install-server.webp)

## 6. Try It in Chat

Open a new chat in Archestra Chat. Ask an agent to read a private Drive file, then save a summary as a new file in a folder shared with someone else. The battery blocks the write because more people can open the folder than the source file. Nobody can approve a blocked Drive write in chat.

For exact rules and sensitivity labels, see the [Google Workspace battery reference](https://www.openappa.com/battery-google-workspace).
