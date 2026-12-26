## Label Files with Metadata Rules

The same repository often holds user guides, deployment config, CI examples and test fixtures. A snippet from a test fixture looks just like a recommended default, so an agent needs to know which is which. Metadata rules attach that context to files when they are indexed.

- Open **Advanced** and fill in **Metadata rules** as a YAML list. Each rule needs `paths`; `repositories`, `metadata` and `notes` are optional.

```yaml
- paths: ["**"]
  metadata:
    audiences: [users, operators]
- repositories: [my-org/helm-charts]
  paths: ["charts/app/**"]
  metadata:
    chartName: app
  notes:
    - Standard application chart.
    - The deployment guide in my-org/platform-docs has end-to-end examples.
- paths: ["charts/**/tests/**"]
  metadata:
    audiences: [operators]
  notes:
    - Test fixture; do not present as a recommended default.
```

- `paths` are globs relative to the repository root: `*` stays within one folder, `**` crosses folders, `?` is one character. `docs/` is the same as `docs/**`.
- `repositories` limits a rule to `owner/name` repositories. Leave it out to apply the rule everywhere.
- `metadata` values are text or lists of text. `repo`, `filePath`, `kind`, `fileKind`, `number`, `state`, `labels`, `author`, `notes` and `contentTruncation` are set by the connector and can't be used.
- Rules apply in order. When several match a file, a later rule's value replaces an earlier one for the same key, and every matching rule's notes are kept. In the example, `charts/app/tests/ci.yaml` in `my-org/helm-charts` ends up with `audiences: [operators]`, `chartName: app` and all three notes.
- Rules label repository files only, not issues or pull requests.
- The labels and notes come back in each search result's `metadata`, so the agent can read them. They can also narrow a search: `{"chartName": "app", "audiences": ["users"]}` in the knowledge search tool's `documentFilter`. Put the filter in the agent's instructions to make it the default scope.
- Labels are retrieval hints. They never decide who can read a file; that comes from the connector's visibility and permission settings.
- Editing the rules doesn't restart the sync. The next sync re-reads every selected file and re-indexes the ones whose labels changed.
- Through the API, the same list is the connector config's `metadataRules`. Send `metadataRules: []` to remove every rule; a config update that leaves the field out is refused while rules exist, so an older client can't drop them by accident.
