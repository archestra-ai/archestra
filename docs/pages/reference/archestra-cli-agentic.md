<!-- TODO: agentic version of the other parts of archestra-cli.md -->

# Archestra CLI: connect Antigravity

`archestra connect antigravity` adds Archestra's tools and shared skills to Antigravity on macOS, Linux and Windows. It can also send Antigravity's model requests through the LLM Proxy. It needs program version 0.5.15 or later. The Antigravity app, its VS Code extension, its IDE and its CLI (`agy`) read the same files, so one connection covers all of them. Any one of them is enough.

`archestra disconnect antigravity` removes what the connection added.

## What it changes

Paths start at the home folder (`%USERPROFILE%` on Windows).

| Place | What the program adds |
| --- | --- |
| `.gemini/config/mcp_config.json` | One entry in `mcpServers`, named after the gateway. It starts `archestra mcp-gateway`, which uses the program's own sign-in. The file holds no token. |
| `.gemini/antigravity-cli/settings.json` | Allow rules for Archestra's own tools, for the CLI. |
| `.gemini/config/plugins/<marketplace>/` | The shared skills, as a plugin. |
| `.gemini/config/config.json` | The `gateway` entry, only with the LLM Proxy. It holds a virtual key made for the user. |

- `git` must be installed when the connection includes skills.
- The program updates the skills about once a day, in the background.
- The program changes only its own entries and files. If another plugin has the same folder name, the connection stops and changes nothing.
- An edit to a shared skill's file is replaced at the next update. A disconnect leaves an edited file in place and names it.

## Model requests through the LLM Proxy

Off by default. Without it, Antigravity keeps using the person's Google plan.

To turn it on, an admin opens **Settings**, then **Connection**, and chooses a Gemini provider key for Antigravity. A computer that connects Antigravity after that gets the gateway entry. A signed-in computer where Antigravity is already connected gets it on its own, while the Archestra tray icon runs and **LLM proxy** is on under **Choose what to connect**. Without the tray icon, run `archestra connect antigravity --part llm-proxy`. Restart Antigravity afterwards.

Until an admin chooses a key, `archestra status` and the tray icon show **LLM proxy: Needs an API key from an admin** for Antigravity.

- Antigravity uses the organization's Gemini key. It cannot use a Google plan at the same time.
- Antigravity reads the gateway's key only from its own settings file. The key is a virtual key, not the provider key, and an admin can revoke it. The program creates the file so that only the user can read it.
- Antigravity accepts only an `https://` address, or an address on the same computer. With another address, the program leaves the model requests as they are and says so.
- Only Gemini models go through the proxy.
- If the person already has a `gateway` entry, a disconnect puts it back.
- `archestra disconnect antigravity --part llm-proxy` removes only this part. Antigravity then asks for the Google sign-in again.

## After the connection

- Quit Antigravity and open it again to load the tools. In the CLI, run `/mcp`.
- The app asks before it uses a tool. To allow the gateway's tools, open **Settings**, then **Permissions**.

## Limits

- Without the LLM Proxy, Guardrails do not see the model's messages. The MCP gateway still applies its own access rules to each tool call.
- Plugins from **Connect** are not installed in Antigravity. Only skills are.

Antigravity's own docs: [MCP](https://antigravity.google/docs/mcp/), [plugins](https://antigravity.google/docs/plugins?tab=app), [skills](https://antigravity.google/docs/skills/).
