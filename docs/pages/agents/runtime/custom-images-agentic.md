## Custom Image Reference

- **Image requirements:** `/bin/sh` and `tmux` on `PATH`; progress/results on stdout or stderr (never print credentials); exit code `0` on success and non-zero on failure; working files and saved sessions under `/home/node`.
- **Supported inference protocols:** Anthropic Messages, OpenAI Responses, or OpenAI Chat Completions.
- **Shared runtime templates:** create, edit, reorder, or hide custom runtime templates under **Settings → Agents → Runtimes** (needs [`organizationSettings:update`](/docs/reference/permissions#organizationSettings:update)). Built-in runtimes cannot have their container image edited. Existing agents keep their saved configuration if a template changes or is removed.
- **Disable ad-hoc custom images:** turn off **Allow custom images** under **Settings → Agents → Runtimes** to remove **Custom image** from the UI picker (existing agents keep running; API and MCP still accept custom images from users allowed to configure any runtime).
- **Repository tokens:** pass tokens like `GITHUB_TOKEN` through the agent's [environment settings](/docs/agents/runtime#clone-a-private-github-repository), never baked into the image.

## Guardrails Header Errors (HTTP 400)

| Message | Fix |
| --- | --- |
| `This run's image did not send the X-Archestra-Runtime-Binding header that Guardrails require.` | Send all four run headers, or rebuild on a current maintained base image, then start a new run. |
| `OpenAPPA runtime binding does not match this run` | Read `ARCHESTRA_AGENT_RUNTIME_BINDING` fresh every time the command starts; do not reuse a previous turn's value. |
| `OpenAPPA session does not match the authenticated runtime workspace` | Set `X-Appa-Session-ID` to `ARCHESTRA_AGENT_RUNTIME_WORKSPACE_ID`. |
