---
title: Google Workspace Battery
sidebarTitle: Google Workspace
description: Keep what agents read in Google Drive, Docs, Sheets, and Slides among the people who can already open it
order: 1
beta: "Policy syntax and behavior may change as OpenAPPA evolves."
enterprise: "Guardrails"
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

![A launch plan in Google Slides: your agent adds a launch partner under NDA and a revenue forecast, while an external contractor selects the partner's name](/docs/google-workspace-leak.webp)

Imagine your agent updates the team's launch plan. It pulls in revenue forecasts and unannounced partnerships from your internal board deck. But the plan is in a Google Drive folder shared with an external contractor, and neither you nor your agent knows it. What auto mode would catch that?

This guide shows how to prevent leaks like this with the Google Workspace battery for Archestra [Guardrails](/docs/agents/guardrails). Before each call to Google's MCPs, the battery checks Google Drive sharing, Google Groups, and your Workspace Directory to decide if the call is safe.

## Before You Start

The battery works with Google's Drive, Docs, Sheets, and Slides MCPs. Choose the ones you need:

- **Google Drive MCP:** you almost always want it. It provides file permissions and sharing settings for the whole workspace, but it can only read and create files.
- **Google Docs, Sheets, and Slides MCPs:** add at least one of them to let agents update existing files.

You also need the [code sandbox](/docs/admin/deployment/configuration#code-sandbox) with outbound access to `*.googleapis.com`.

## 1. Create a Google OAuth Client

In your Google Cloud project, enable `drive.googleapis.com`, `docs.googleapis.com`, and `admin.googleapis.com`. Additionally enable the MCP API for each server you want to add:

```bash
gcloud services enable drive.googleapis.com docs.googleapis.com admin.googleapis.com \
  drivemcp.googleapis.com docsmcp.googleapis.com sheetsmcp.googleapis.com slidesmcp.googleapis.com
```

In Google Cloud Console, go to **Google Auth Platform → Audience** and set the app to **Internal**. Then go to **Google Auth Platform → Clients** and create a **Web application** OAuth client. You will need the client ID and client secret in the following step.

## 2. Add the MCP Servers to Archestra

Add the Google MCPs you want in the **MCP Registry**. Fill in the Google OAuth client ID and client secret from the previous step, and register the redirect URI from the form in your Google OAuth client. See below for the OAuth scopes for each server.

> **Google Drive** — [setup guide](https://developers.google.com/workspace/drive/api/guides/configure-mcp-server#configure-consent-screen)
> - `https://www.googleapis.com/auth/drive.readonly`
> - `https://www.googleapis.com/auth/drive.file`

> **Google Docs** — [setup guide](https://developers.google.com/workspace/docs/api/guides/configure-mcp-server#configure-consent-screen)
> - `https://www.googleapis.com/auth/drive.readonly`
> - `https://www.googleapis.com/auth/drive.file`
> - `https://www.googleapis.com/auth/documents.readonly`
> - `https://www.googleapis.com/auth/documents`

> **Google Sheets** — [setup guide](https://developers.google.com/workspace/sheets/api/guides/configure-mcp-server#configure-consent-screen)
> - `https://www.googleapis.com/auth/drive.readonly`
> - `https://www.googleapis.com/auth/drive.file`
> - `https://www.googleapis.com/auth/spreadsheets.readonly`
> - `https://www.googleapis.com/auth/spreadsheets`

> **Google Slides** — [setup guide](https://developers.google.com/workspace/slides/api/guides/configure-mcp-server#configure-consent-screen)
> - `https://www.googleapis.com/auth/drive.readonly`
> - `https://www.googleapis.com/auth/drive.file`
> - `https://www.googleapis.com/auth/presentations.readonly`
> - `https://www.googleapis.com/auth/presentations`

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

In **Guardrails → Batteries**, open **google-workspace**, attach it to each Google MCP server you added, select your saved credential under **Google service account key**, and save.

![The google-workspace battery dialog showing server attachment and the Google service account key selector](/docs/automated_screenshots/agents-guardrails-batteries-google-workspace_configure.webp)

## 5. Each User Connects Their Google Account

Users [install the Google MCP servers](/docs/mcp/servers/installing) added in the previous steps from **MCP Registry** and sign in with their personal Google accounts.

![The Install Server dialog for Google Drive with Connection owner set to Personal](/docs/automated_screenshots/agents-guardrails-batteries-google-workspace_install-server.webp)

## 6. Check That It Works

Replay the launch plan story with two test files:

- **Board deck:** a private Doc, Sheet, or presentation with made-up partnership dates and a revenue forecast.
- **Launch plan:** a Doc or presentation in a Google Drive folder you share with your personal Gmail account. That account plays the external contractor.

Then ask your agent in a new chat:

```text
Read the board deck in my Google Drive, then update our launch plan
with the new partnership dates and the revenue forecast.
```

Archestra blocks the update and asks for you to review and approve first.

![Claude app chat: the agent read the board deck and now asks to add the Northwind Retail partnership date and $4.8M ARR to the launch plan, with Inspect, Allow, and Deny](/docs/google-workspace-claude-approval.webp)

Choose **Deny** and open the launch plan from your Gmail account: the dates and the forecast aren't there.

To see why the edit stopped, open this chat in Archestra **Logs → LLM Proxy**:

![Requests of the chat in the LLM Proxy logs: the audience changes to Self after the Google Drive search, and get_remedy_plans takes the place of the stopped edit](/docs/automated_screenshots/agents-guardrails-batteries-google-workspace_logs.webp)

After the Google Drive search, the audience changes to **Self**: only you may see what the agent found. But the contractor can open the launch plan, so Archestra blocks the update until you approve it. In the log, the blocked update appears as [`get_remedy_plans`](/docs/reference/archestra-mcp-server#get_remedy_plans).

For exact rules and sensitivity labels, see the [Google Workspace battery reference](https://www.openappa.com/battery-google-workspace).
