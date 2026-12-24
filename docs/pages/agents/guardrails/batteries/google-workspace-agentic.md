## Reference Details

### Setup Summary and Endpoints

- **Google Cloud APIs:** enable `drive.googleapis.com`, `docs.googleapis.com`, `admin.googleapis.com`, and `drivemcp.googleapis.com`.
- **Supported Google MCP server and OAuth scopes:**
  - Google Drive (`https://drivemcp.googleapis.com/mcp/v1`): `drive.readonly`, `drive.file`
- **Setup order:** (1) create an **Internal** **Web application** OAuth client in Google Cloud Console, (2) add the Google Drive MCP server in **MCP Registry** with the client ID, secret, redirect URI, and scopes, (3) create the service account JSON key, grant domain-wide delegation (`drive.readonly`, `admin.directory.user.readonly`, `admin.directory.group.member.readonly`), add `"subject"` with a Workspace administrator's email, and save it as an **Organization** **Custom secret** in **Settings → Credentials**, (4) attach the Google Drive MCP server and select the saved **Google service account key** in **Guardrails → Batteries → google-workspace**, (5) each user installs the server in **MCP Registry** with **Personal** as the connection owner.
- **Required Archestra permissions:** [`mcpRegistry:create`](/docs/reference/permissions#mcpRegistry:create) to add the MCP server, [`guardrailsPolicy:update`](/docs/reference/permissions#guardrailsPolicy:update) to attach the battery, and [`credential:create`](/docs/reference/permissions#credential:create) to save the organization service account key.
- **Credentials:** the organization service account key (`APPA_PROVIDER_GOOGLE_WORKSPACE_DIRECTORY`) checks everyone's files and reads the Workspace Directory. The caller's own Google sign-in from their personal connection (`APPA_PROVIDER_GOOGLE_WORKSPACE_TOKEN`) then only tells the battery which Google account they use. It checks files only when no service account key is set.
- **Not covered:** Google's separate Docs, Sheets, and Slides MCP servers.

### Action Rules and Limits

- **Search and read:** allowed. File content stays within the file's sharing audience, and search results stay private to the caller. Every result marks the session `suspicious`, because anyone can share a file with the user.
- **Create, copy, or change a file:** allowed when everyone who can open the target may see what the session has read. A target that other people can open also needs a trusted session.
- **No approval:** a policy authority cannot waive the audience check. Any authority that permits `audience_missing` must list `google-workspace` in `except_tags`, and Archestra adds it to the starter policy's `human-approval`.
- **Share, comment, request access, or trash:** always blocked.
- **Chat and channel restrictions:** Archestra allows Google Drive calls only in private chats. Calls are refused in shared chats, project chats, scheduled runs, and Slack, MS Teams, email, or webhook conversations.
- **Existing files (`drive.file`):** Google's `drive.file` scope grants write access only to files the agent created, not files created by people.
- **New files in company accounts:** if Google shares new files with the whole organization by default, agents cannot save private data to them. If your organization keeps new files private by default, ask the APPA Keeper to add `new files: private` to the `hint` of `google-workspace.drive-account`.
- **External OAuth consent screen:** Google signs external test users out every 7 days until the app is published. The battery accepts a personal Google account whose address differs from the work address. With the service account key, a company account must be the user's own.

### Troubleshooting

<span id="key-creation-is-disabled"></span>

- **Service account key creation is disabled (`iam.managed.disableServiceAccountKeyCreation`):** Google enables this organization policy by default on newer organizations. Have an **Organization Policy Administrator** (`roles/orgpolicy.policyAdmin`) disable `iam.managed.disableServiceAccountKeyCreation` for the project, download the JSON key, and re-enable the constraint afterward (existing keys keep working).
- **`Tool name conflict` badge:** more than one MCP server shares the same tool prefix (such as `google_drive`), including servers in other environments. Keep one server per prefix and remove or rename duplicates.
- **`Removed server` (`google_drive__*`):** the battery points to a deleted or conflicting tool prefix. Resolve any prefix conflict above and attach the battery to the active server.
- **Repeated sign-in prompts:** ensure the user installed the Google Drive MCP server with **Personal** as the connection owner, has only one personal connection to it, and re-authenticates if the Google OAuth session expired.
