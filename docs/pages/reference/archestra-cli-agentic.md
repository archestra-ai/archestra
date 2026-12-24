<!-- TODO: agentic version of the other parts of archestra-cli.md -->

# Archestra CLI: connect Antigravity

`archestra connect antigravity` adds Archestra's tools, shared skills and plugins to Antigravity on macOS, Linux and Windows. It needs program version 0.5.15 or later. The Antigravity app, its IDE and its CLI (`agy`) read the same files, so one connection covers all three. Any one of them is enough.

`archestra disconnect antigravity` removes what the connection added.

## What it changes

Paths start at the home folder (`%USERPROFILE%` on Windows).

| Place | What the program adds |
| --- | --- |
| `.gemini/config/mcp_config.json` | One entry in `mcpServers`, named after the gateway. It starts `archestra mcp-gateway`, which uses the program's own sign-in. The file holds no token. |
| `.gemini/antigravity-cli/settings.json` | Allow rules for Archestra's own tools, for the CLI. |
| `.gemini/config/plugins/<marketplace>/` | The shared skills, as a plugin. |
| `.gemini/config/plugins/<plugin>/` | Each [plugin](/docs/agents/plugins) made for Antigravity that you can use, with its skills, hooks, subagents, rules and MCP servers. |

- `git` must be installed when the connection includes skills or plugins.
- The program updates them about once a day, in the background.
- To add plugins that are new in Archestra, run `archestra connect antigravity` again.
- The program changes only its own entries and files. If you already have a plugin with the same folder name, yours stays, and the program says that it did not add the other one. For the shared skills, the connection stops and changes nothing.
- An edit to a file of a skill or plugin is replaced at the next update. A disconnect leaves an edited file in place and names it.

## After the connection

- Quit Antigravity and open it again to load the tools and plugins. In the CLI, run `/mcp` or `/plugin`.
- The app asks before it uses a tool. To allow the gateway's tools, open **Settings**, then **Permissions**.

## Limits

- Antigravity's model requests do not go through the LLM Proxy. The app and the IDE have no setting for another model address.
- Because of that, Guardrails do not see the model's messages. The MCP gateway still applies its own access rules to each tool call.
- Antigravity gets only plugins made for Antigravity. Archestra does not convert plugins of other clients.

Antigravity's own docs: [MCP](https://antigravity.google/docs/mcp/), [plugins](https://antigravity.google/docs/plugins?tab=app), [skills](https://antigravity.google/docs/skills/).
