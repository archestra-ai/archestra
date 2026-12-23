## Operational Reference

- **Policy composition:** attaching a battery adds `batteries/<name>/appa.toml` to `include` in `appa.toml` and maps the battery's namespace to one or more attached MCP server tool prefixes under `[aliases.mcp]` (for example `google-workspace = ["google_drive", "google_docs"]`).
- **Runtime helpers:** batteries can bundle Python scripts for audience sources (`[externals.audience.*]`), annotators (`[externals.annotators.*]`), context providers (`[externals.context.*]`), sanitizers (`[externals.sanitizers.*]`), and readiness checks (`[battery.readiness]`). These run in the code sandbox and require outbound network access to the service's API.
- **Multi-user target filter:** Archestra serves only bundled batteries that declare a `multi-user` target in `appa-package.toml`; single-user-only batteries (such as `slack`) are excluded.
- **Required permissions:** [`guardrailsPolicy:update`](/docs/reference/permissions#guardrailsPolicy:update) to attach or detach batteries, and [`credential:create`](/docs/reference/permissions#credential:create) to create organization credentials for batteries that query external APIs.

## Building a Custom Battery

- **Authoring skill:** load the `appa-battery` skill before authoring or editing a custom battery — see the [Write a Battery guide](https://www.openappa.com/write-a-battery) and skill source at [archestra-ai/OpenAPPA `integrations/appa-battery`](https://github.com/archestra-ai/OpenAPPA/tree/main/integrations/appa-battery). On an Archestra MCP gateway, load it directly with `load_skill(name="appa-battery")`.
- **Reference examples:** browse bundled batteries in [archestra-ai/OpenAPPA `marketplace/batteries`](https://github.com/archestra-ai/OpenAPPA/tree/main/marketplace/batteries):
  - Pure declarative TOML rules (no helper scripts): `notion`, `sentry`, `cloudflare`, `launchdarkly`.
  - Live audience source and visibility annotators: `github`, `linear`, `huggingface`, `databricks`.
  - Multi-server personal login + organization credential fallback + sanitizer: `google-workspace`.
- **Package layout in the Git sync repo:** create `batteries/<name>/` containing `appa.toml` (base tool rules) and `appa-package.toml` (manifest declaring `namespaces`, optional `helpers`, `[battery.readiness]`, and `[battery.targets.multi-user]`), plus `multi-user.toml` and any Python helper scripts and tests.
- **Repository rules and limits:** root `appa.toml` must include `"batteries/*/appa.toml"`. Custom batteries cannot claim tools already claimed by bundled batteries or another custom battery; hidden files, Python caches, submodules, and symlinks are rejected. Limits: 64 batteries, 64 text files per battery, 1,000 files and 8 MiB total.
- **Activation:** merge the pull request adding `batteries/<name>/`, wait for [Git sync](/docs/agents/guardrails/git-sync), then attach the battery to the target MCP server under **Guardrails → Batteries** (or via APPA Keeper).
