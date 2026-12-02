## Account Resolution Reference

| Layer | Scope | Can Fix |
| --- | --- | --- |
| Runtime | Every agent on the runtime (applied live on save; does not overwrite stored agent settings) | Account kind (subscription vs. company key), shared team/org connection, model |
| Agent | Every run of one agent (requires **Can use** on the runtime when the runtime leaves accounts open) | Account kind, connection, model |
| Person | Only that user's own runs on that agent | Account kind (when allowed), connection and model (when not locked above) |

Runtime-specific rules:

- **Personal subscriptions supported:** Claude Code, Codex, Grok Build, GitHub Copilot CLI, and custom images configured for Claude Code. All other runtimes use a company API key only.
- **GitHub Copilot CLI:** uses each person's Copilot subscription or a connected enterprise plan instead of a provider API key. With no enterprise plan connected, only personal subscriptions are available.
- **Codex:** runs on a company OpenAI API key do not require a ChatGPT subscription. When both options are allowed, runs default to each person's ChatGPT subscription until they switch.
- **Runtime connection rules:** only connections shared with a team or the organization can be pinned at the runtime level (never personal API keys). If a pinned connection or model is deleted, runs stop until another is selected or the pin is cleared.
- **Per-person choice behavior:** switching to a personal subscription clears the user's saved company connection and model pick for that agent. An agent locked to a company API key still honors the user's connection and model picks for whichever fields remain unlocked.
- **Unattended runs:** runs started by a service account, team, or organization without a human user follow the agent's own setting.
