## Tool and Access Modes

Configure tools, knowledge, and agents under the gateway's **Settings** tab:

- **Default personal tool mode:** **Settings → MCP → Default personal tool mode** controls whether new personal gateways and My Assistant agents start with **All tools** or **Manual**.
- **All tools:** Includes every tool and knowledge source the signed-in person can access, automatically picking up newly installed servers.
- **Manual:** Includes only selected tools and sources. For each tool, pin a shared account or choose **Resolve at call time** to use each person's own account.
- **Progressive tool loading:** Enabled by default so clients receive [`search_tools`](/docs/reference/archestra-mcp-server#search_tools) and [`run_tool`](/docs/reference/archestra-mcp-server#run_tool). Disable it in **Manual** mode when a client requires the full tool list up front.
- **Better tool search:** Runs automatically when the organization has a default LLM key, sending each tool's name, description, and input schema once to generate search keywords (billed in LLM logs).

## Access, Knowledge, and Skills Rules

- **Gateway access grant:** Access to a gateway is granted independently; a user who can access a gateway can use its shared tools even without access to the server in MCP Registry.
- **Service-account keys:** Act with the service account's granted access (including knowledge sources granted to the account, its team, or the organization), not the creator's personal access. Legacy team and organization tokens migrate to service accounts.
- **Skills over MCP:** Configured under **Advanced → Skills over MCP** as **All skills** (all organization skills in the gateway's [environment](/docs/admin/environments)) or **Manual**. Templated skills, other users' personal skills, and names violating the [Agent Skills specification](https://agentskills.io/specification) cannot be published (**Manual** explains why; **All skills** skips them).
- **Custom headers:** Pass client headers (such as a tenant ID) to HTTP upstream servers under **Advanced → Custom headers**. Stdio servers cannot receive custom headers.
- **Description:** Sent to connecting clients as the MCP server instructions.
