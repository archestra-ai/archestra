<!-- TODO: agentic version of perforce.md -->

## Label Files from the Depot

Files can be labelled with a `.archestra/knowledge.yaml` in each configured depot path. It works as it does for [GitHub](/docs/knowledge/connectors/github#label-files-from-the-repository), with globs relative to that depot path. Changing the rules makes the next sync read every file again. If any rules file is invalid, the whole connector waits until it is fixed.
