<!-- TODO: agentic version of setup.md -->

## Run agents on people's computers

A deployment without a Kubernetes cluster runs its agents on the computers of the people who start them, with the Claude Code or Codex installed there. A deployment with a cluster always uses the cluster. There is nothing to configure: the `backend` of an agent's `runtime` is `computer` instead of `kubernetes`, and `GET /api/config` returns the one this deployment uses in `features.agentRuntimeBackend.name`.

### Connect a computer

Each person connects their own computer. It needs Node 22 or newer and a checkout of the repository.

1. Open `/agent-bridge` and click **Connect a computer**.
2. Run the command it shows. Keep `--agent-runs <folder>`: without it, the computer refuses agent runs.

| Option | Default | Meaning |
| --- | --- | --- |
| `--agent-runs <folder>` | off | Lets agent runs work here, each in a folder of its own inside this one. |
| `--agent-permissions <mode>` | `acceptEdits` | The most a run may do. Nobody is there to approve more. `plan` reads, `acceptEdits` also changes files in the run's folder, `bypassPermissions` does anything the person can do. |
| `--agent-env <NAME>` | none | Lets agents set this environment variable. Names that end in `_TOKEN`, `_KEY`, `_KEY_ID`, `_SECRET`, or `_PASSWORD` need no permission. Repeat it for several. |

### What a run gets

- A run goes to a computer of the person it acts as, never to someone else's. A follow-up goes to the same computer.
- Model calls go through the LLM Proxy and tools through the MCP Gateway, with credentials that end with the run.
- The harness gets its own settings and history, and none of the person's other environment variables. It still runs as that person: a folder of its own is not a sandbox.
- Files stay on the computer. Deleting the run does not delete them.

### What does not work there

- Runs started by a service account or a team, because they have no computer.
- Custom images, and harnesses other than Claude Code and Codex.
- Agents with a restricted network policy or privileged mode. The run is refused, because nothing on the computer would enforce the setting.
- The live terminal, workspace file tools, port forwarding, tiers, and more than 32 MB of attached files.
- Messages to Codex while it works. Send them when the turn ends.
- More than one Archestra replica. The connection to a computer lives in one process.

A run fails to start with `launch.computer_unavailable` when no computer of the person can take it. The reason says what to do.
