## Label Files from the Repository

Commit `.archestra/knowledge.yaml` to the default branch to tell agents what a file is for, such as a guide or a test fixture:

```yaml
rules:
  - paths: ["**"]
    metadata:
      audiences: [users, operators]
  - paths: ["charts/**/tests/**"]
    metadata:
      audiences: [operators]
    notes:
      - Test fixture; not a recommended default.
frontMatter: [audiences, status]
```

- **`paths`**: globs from the repository root. `*` stays within a folder; `**` crosses folders.
- **`metadata`**: any key with text or a list of texts. When several rules match, the last one wins for each key.
- **`notes`**: guidance for the agent. Notes from every matching rule are kept.
- **`frontMatter`**: fields to copy from each Markdown file's front matter. These win over the rules.

Agents see the labels and notes in search results, and can filter by them with `documentFilter`: `{"audiences": ["users"]}`. To search one folder, use `{"filePath": "docs/"}`.

Labels apply to repository files on the next sync, and never change who can read a file. If the rules file is invalid, the sync run reports an error and that repository's files stay as last indexed until you fix it.
