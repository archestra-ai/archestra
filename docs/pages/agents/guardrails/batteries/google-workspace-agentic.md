## Reference Details

### Setup Summary and Endpoints

- **Google Cloud APIs:** enable `drive.googleapis.com`, `docs.googleapis.com`, `admin.googleapis.com`, and the MCP API for each server you add (`drivemcp.googleapis.com`, `docsmcp.googleapis.com`, `sheetsmcp.googleapis.com`, `slidesmcp.googleapis.com`).
- **Supported Google MCP servers and OAuth scopes:**
  - Google Drive (`https://drivemcp.googleapis.com/mcp/v1`): `drive.readonly`, `drive.file`
  - Google Docs (`https://docsmcp.googleapis.com/mcp/v1`): `drive.readonly`, `drive.file`, `documents.readonly`, `documents`
  - Google Sheets (`https://sheetsmcp.googleapis.com/mcp/v1`): `drive.readonly`, `drive.file`, `spreadsheets.readonly`, `spreadsheets`
  - Google Slides (`https://slidesmcp.googleapis.com/mcp/v1`): `drive.readonly`, `drive.file`, `presentations.readonly`, `presentations`
- **Setup order:** (1) create an **Internal** **Web application** OAuth client in Google Cloud Console, (2) add the Google MCP servers in **MCP Registry** with the client ID, secret, redirect URI, and scopes, (3) create the service account JSON key, grant domain-wide delegation (`drive.readonly`, `admin.directory.user.readonly`, `admin.directory.group.member.readonly`), add `"subject"` with a Workspace administrator's email, and save it as an **Organization** **Custom secret** in **Settings → Credentials**, (4) attach all added Google MCP servers and select the saved **Google service account key** in **Guardrails → Batteries → google-workspace**, (5) each user installs each server in **MCP Registry** with **Personal** as the connection owner.
- **Required Archestra permissions:** [`mcpRegistry:create`](/docs/reference/permissions#mcpRegistry:create) to add the MCP servers, [`guardrailsPolicy:update`](/docs/reference/permissions#guardrailsPolicy:update) to attach the battery, and [`credential:create`](/docs/reference/permissions#credential:create) to save the organization service account key.
- **Credentials and shared file IDs:** Docs, Sheets, and Slides share their file IDs with Google Drive, so attaching all used servers under the single `google-workspace` battery enforces sharing permissions across all four servers and all Guardrails-covered tools. The organization service account key (`APPA_PROVIDER_GOOGLE_WORKSPACE_DIRECTORY`) checks everyone's files and reads the Workspace Directory. The caller's own Google sign-in from their personal connection (`APPA_PROVIDER_GOOGLE_WORKSPACE_TOKEN`) then only tells the battery which Google account they use. It checks files only when no service account key is set.

### Action Rules and Limits

- **Search and read:** allowed; read data stays within the file's sharing audience (search results stay private to the caller). A read of text that somebody outside the company can have written, or of the cells of any Google Sheet, makes the session `suspicious`, and each later change to a file then needs an approval.
- **Create, copy, or edit:** allowed when everyone who can open the target file may see what the session has read. Google Drive MCP only creates and reads files; editing Docs, Sheets, or Slides content requires the corresponding MCP server.
- **Share, request access, or trash:** each call needs an approval, where the policy lets somebody give it. A reply to a comment is checked as a change to its file.
- **Chat and channel restrictions:** Archestra allows Google Drive, Docs, Sheets, and Slides calls only in private chats. Calls are refused in shared chats, project chats, scheduled runs, and Slack, MS Teams, email, or webhook conversations.
- **Existing files (`drive.file`):** Google's `drive.file` scope grants write access only to files the agent created, not files created by people.
- **New files in company accounts:** a new file counts as private to its owner, as Google makes it. If your Google Workspace administrator opens each new file to the whole company, see [Change What the Battery Decides](#change-what-the-battery-decides).
- **External OAuth consent screen:** Google signs external test users out every 7 days until the app is published. The battery accepts a personal Google account whose address differs from the work address. With the service account key, a company account must be the user's own.

### Change What the Battery Decides

The battery has no settings, and Archestra refuses a `hint` on its annotators. Change its decisions in your own policy, as for every battery. A rule of yours replaces the battery's whole rule for that tool, so keep its `annotator`, or the tool loses its Google check. In the examples, `google_drive` is the tool prefix of the MCP server.

- **Block instead of asking:** list `google-workspace`, or the tag of one server (`google-drive`, `google-docs`, `google-sheets`, `google-slides`), in `except_tags` of the authority. For one tool, copy the battery's rule, add a tag of your own, and list that tag.
- **Sheets that hold no text from outside:** repeat the annotator with `ranks = ["trusted"]`. A read of a Sheet then never lowers trust, also where somebody outside the company can edit it.

  ```toml
  [[policy.annotator]]
  name = "google-workspace.spreadsheet-readers"
  ranks = ["trusted"]
  audiences = ["self", "@google-workspace:full-members", "@google-workspace:file/$spreadsheetId"]
  marks = ["blocked"]
  effects = ["google-workspace.changed"]
  ```

- **New files that the whole company can open:** require data that the company may see. Do the same for the server's tool that copies a file.

  ```toml
  [[policy.tool]]
  name = "mcp/google_drive/create_file"
  parameters = { type = "object", properties = { title = { type = "string" }, contentMimeType = { type = "string" }, textContent = { type = "string" }, base64Content = { type = "string" }, parentId = { type = "string", minLength = 1 }, disableConversionToGoogleType = { type = "boolean" } }, required = ["title"], additionalProperties = false }
  annotator = "google-workspace.drive-readers"
  requires = { audience = { contains = ["@google-workspace:full-members"] } }
  tags = ["google-workspace", "google-drive"]
  ```

- **Ask before each change to a file that people outside the company can open:** start sessions as internal. This applies to every tool in the policy, not only Google's.

  ```toml
  [policy.deployment]
  starting_label = { audience = ["@google-workspace:full-members"] }
  ```

### Troubleshooting

<span id="key-creation-is-disabled"></span>

- **Service account key creation is disabled (`iam.managed.disableServiceAccountKeyCreation`):** Google enables this organization policy by default on newer organizations. Have an **Organization Policy Administrator** (`roles/orgpolicy.policyAdmin`) disable `iam.managed.disableServiceAccountKeyCreation` for the project, download the JSON key, and re-enable the constraint afterward (existing keys keep working).
- **`Tool name conflict` badge:** more than one MCP server shares the same tool prefix (such as `google_drive`), including servers in other environments. Keep one server per prefix and remove or rename duplicates.
- **`Removed server` (`google_drive__*`):** the battery points to a deleted or conflicting tool prefix. Resolve any prefix conflict above and attach the battery to the active server.
- **Repeated sign-in prompts:** ensure the user installed each Google MCP server with **Personal** as the connection owner, has only one personal connection per server, and re-authenticates if the Google OAuth session expired.
