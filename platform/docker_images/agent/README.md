# Curated Agent images

These are the maintained container images behind the Agent catalog. Every
image satisfies the same runtime contract: a POSIX shell and `tmux`, a
non-root working directory and the invoking user's Agent-scoped MCP gateway endpoint. Provider-backed runs also receive an Archestra LLM proxy virtual key.

| Target | Agent command | Inference API |
| --- | --- | --- |
| `agent-claude-code` | `archestra-claude-code` | Anthropic Messages |
| `agent-codex` | `archestra-codex` | OpenAI Responses |
| `agent-opencode` | `archestra-opencode` | OpenAI Responses |
| `agent-hermes` | `archestra-hermes` | OpenAI Chat Completions |
| `agent-openclaw` | `archestra-openclaw` | OpenAI Chat Completions or OpenAI Responses |
| `agent-grok` | `archestra-grok` | OpenAI Chat Completions |
| `agent-kimi` | `archestra-kimi` | OpenAI Chat Completions |
| `agent-copilot` | `archestra-copilot` | OpenAI Chat Completions |

All targets inherit the same tools from `agent-base`:

| Capability | Included tools |
| --- | --- |
| Repository and PR work | Git, GitHub CLI 2.100.0, SSH client, jq, ripgrep |
| Independent code review | Nitpicker, pinned to a revision with reviewer deadlines and OpenTelemetry support |
| Browser automation and recording | Playwright 1.64.0, Chromium, shot-scraper 1.12 |
| Media processing | FFmpeg/ffprobe, H.264 and AAC encoding, subtitle rendering, fonts |
| Project tooling | Node.js 24, pnpm through corepack 0.36 (a repository's pinned `packageManager` version, else 11.28.7, which a pin elsewhere never replaces), Python 3, uv/uvx, Rust 1.97 with Cargo, C/C++ build tools, OpenSSL headers, pkg-config, tmux |
| Local database | PostgreSQL 18 with pgvector, from the PostgreSQL project's Debian repository |

These are enough to run the Archestra platform itself from a checkout, without
Docker or Kubernetes. The Rust toolchain is read-only; Cargo's registry and
`cargo install` output go to `~/.cargo`. PostgreSQL ships without a cluster: an
agent runs `initdb` under HOME, and the shared `/var/run/postgresql` socket
directory lets `psql` connect without flags.

`environment.md` tells the agent what this image installs, and that PostgreSQL
is not running. Images built on this one inherit it, so it leaves out anything
they can change, such as the user, sudo, Docker, or the working directory. Every maintained launcher
appends it to the Agent's instructions (`archestra-agent-instructions`), after
the platform's own section on persistent files and forwarded ports. Update it
whenever the image's tools change.

Browser tools live in `/opt/agent-tools`, with their commands exposed on PATH.
Python scripts importing Playwright can use `/opt/agent-tools/bin/python`;
project-specific Python dependencies belong in their own virtual environment.
The matching Chromium binaries live at `$PLAYWRIGHT_BROWSERS_PATH`
(`/opt/playwright`), outside the writable home/workspace mounts. The Playwright
driver runs on the image's Node.js: the Node build its wheel bundles falls
behind Node's security releases, and the release image scan rejects it. Projects using
a different Playwright version must install its matching browser into a writable
cache, or prepare it in a derived image.

Skills supply Nitpicker configuration, review procedures, recording scripts,
and delivery behavior. The image contains no repository selection, organization
prompts, promotion workflow, model credentials, or messaging destinations.
Configure these on the Agent and load the relevant skills through its gateway.
Sending generated media to Slack, email, or another service uses the Agent's
authorized integrations; installing recording tools does not grant delivery access.

A fresh runtime starts in `/home/node/workspace` without selecting or cloning a
repository. Name the repository and setup procedure in the Agent's prompt,
task, or assigned skill. A derived image can prepare a checkout before invoking
the maintained launcher when deterministic startup is needed.

Browser dependencies are pinned with hashes in `requirements.lock`; regenerate
it from `requirements.in` using the command in the lock header after reviewing
updates.

On stable platform releases, the templates use the approved `:latest` aliases.
Release candidates and development deployments keep matching fixed tags, so
they do not pull a CLI from an older stable release. Agent Runtime
stores the selected image on each Agent; existing pinned Agents need a one-time
Image edit to follow the stable alias. Floating-tag runs cold-start so a warm
container cannot retain a previous image after its tag moves.

Build a target from `platform/`:

```bash
docker build -f docker_images/agent/Dockerfile --target agent-codex -t agent-codex:dev .
```

Tilt pulls the public GAR images by default. Set
`ARCHESTRA_AGENT_RUNTIME_IMAGE_TAG=dev` to build all eight targets locally and
use them for Agent Runtime workspaces.

The native wrappers create client configuration at run time under `/var/run/archestra`. Credentials are never baked into images. On the provider path, the runtime receives a temporary virtual key and routes inference through the Agent-scoped LLM proxy. The upstream provider credential stays in the backend.

## Memory limits

The agent's shell commands take the highest OOM score, 1000. The client, its
launcher, tmux and PID 1 keep the container's own score. On a node that kills
one process at a container's memory limit (the kubelet's
`singleProcessOOMKill`), the kernel then kills the command, and the agent sees
it fail instead of losing its session. A process with score 1000 is one of the
agent's commands.

How each client gets it:

- **Claude Code, Codex, OpenCode, Hermes, Grok Build, Kimi Code**: these run
  commands with `bash -c`. Each launcher exports
  `BASH_ENV=archestra-command-oom-score.sh` just before it starts the client,
  and that file raises the shell's score. Claude Code and Kimi Code give the
  shell a socket for its input, sometimes with `SHLVL=0`. Bash then reads
  `/etc/bash.bashrc` instead of `BASH_ENV`, and the image's `/etc/bash.bashrc`
  runs the same file. A hook script the launcher wrote to the runtime
  directory keeps its score when the client runs it as `bash -c <hook>`, as
  Codex does.
- **OpenClaw** raises the score of every process it starts on its own and
  drops `BASH_ENV`, so its launcher sets nothing.
- **GitHub Copilot CLI** drops `BASH_ENV` and starts
  `bash --norc --noprofile`. Its launcher raises every shell the client starts,
  and every process below one, ten times a second, so a command can run for up
  to 0.1 s with the container's score. The launcher is a child subreaper: a
  process a command leaves behind stays below it and is raised too.

A `BASH_ENV` that the client's environment already had, such as a derived
image's own, still runs after the hook in the client's non-interactive shells.
`tests/command-oom-score.py` checks each client during the image build: its
shell tool's command, a process the command starts and a process it leaves
behind all get 1000, and the client and launcher keep their score.

### Memory warden

With the kubelet's default on cgroup v2 (`memory.oom.group`), a container that
reaches its memory limit loses every process, the client's session included,
whatever the scores. `archestra-agent-init` starts `archestra-memory-warden`
(once per container) for that case. It polls the memory the kernel cannot
reclaim (anonymous and shared memory, kernel stacks, page tables, sockets,
unreclaimable slab) every 200 ms, and when that comes within a reserve of the
limit (7.5% of it, at least 0.3 GiB and at most 1 GiB), or memory pressure
stalls the container while close to it, it SIGKILLs the agent command with the
most anonymous memory: a process with score 1000 under the agent's terminal
(the tmux server on the default socket), with its whole process group when
every member is one, and only when that frees at least the overshoot (and
64 MiB), except within the last quarter of the reserve, where any command over
64 MiB goes: memory held by what it never stops is noted once a minute in
`memory-warden.notes.log` instead of costing every small command. The client, its launcher, tmux, PID 1 and anything
detached from the agent's terminal (a dev stack's servers on their own tmux
socket, PostgreSQL) are never stopped. The command's stderr gets a line saying
why (appended, without blocking); each stop is a JSON line in `/var/run/archestra/memory-warden.log`, which
the platform's memory-kill report and the repository's type-check and test
reports count next to the kernel's `oom_kill`. On a node with
`singleProcessOOMKill` the kernel's own choice backs it up.
`tests/memory-warden.py` checks the trigger, the victim choice and one stop.

Claude Code personal subscriptions use a token from the configured secrets backend. The wrapper sends inference through the Agent-scoped LLM proxy with a personal passthrough key, so token usage appears in proxy logs. The OAuth token remains the provider credential; subscription requests do not count toward metered cost limits. MCP calls use the Agent-scoped gateway and its tool policies.

Delegated Claude Code assignments stay open until registered background work finishes and the main agent handles its result. This includes shells, subagents and native scheduled monitors. Stop background servers and delete recurring monitors when the assignment is done. Unregistered detached processes are not detected. See the [background-work contract](runtime-contract.md#background-work-in-maintained-images) for lifecycle and failure rules. Codex and OpenCode adapters are not included.

`tests/claude-background-work.py` exercises the pinned Claude binary and retained tmux runtime with scripted model and MCP HTTP endpoints. Image builds run all six short cases. For the ten-minute check, run `BackgroundWorkTest.test_background_review_keeps_turn_open` inside a maintained Claude image with `ARCHESTRA_TEST_BACKGROUND_SECONDS=600`.

Maintained clients send `ARCHESTRA_AGENT_RUNTIME_TASK_ID` as `X-Archestra-Run-Id` to label one turn. They send `ARCHESTRA_AGENT_RUNTIME_WORKSPACE_ID` as both `X-Archestra-Session-Id` and `X-Appa-Session-ID` to keep the conversation together across turns and follow-ups. New wrappers must use the same stable session ID on proxy and MCP gateway requests; see the [runtime image contract](runtime-contract.md#runtime-environment).

All eight targets also export their native message and tool history to
`$ARCHESTRA_AGENT_RUNTIME_DIR/readable-transcript.json`. The control plane
validates and persists this provider-neutral artifact independently of the
terminal recording. Custom images can opt into the same completed-run view by
implementing the [runtime image contract](runtime-contract.md#readable-transcript). The same reference covers required tools, input files, steering, and injected environment variables.

Files attached to the initial Chat instruction are written under
`ARCHESTRA_AGENT_RUNTIME_ATTACHMENTS_DIR` before the client
starts. The task names their absolute paths, and
`ARCHESTRA_AGENT_RUNTIME_ATTACHMENTS_MANIFEST` contains their
original names, paths, media types, and sizes.

Native clients receive the provider's own model slug so their built-in model
metadata and capability detection continue to work. The task's single-provider virtual
key makes that slug unambiguous at the Model Router; general multi-provider
keys still require provider-qualified ids.

When an Agent declares `GITHUB_TOKEN`, the launch contract also supplies the
GitHub CLI's canonical `GH_TOKEN` alias and configures the CLI as Git's
credential helper before the Agent command starts. Clone, push, and
pull-request workflows therefore remain non-interactive using the selected
personal or organization credential. GitHub App tokens are projected into a
renewable credential file; the maintained `gh` wrapper rereads it on every
invocation, including Git credential-helper calls. Custom clients that cache
a token must adopt the file contract described in `runtime-contract.md`. GitHub SSH clone URLs are normalized
to that authenticated HTTPS transport, so a catalog Agent does not also need a
separate SSH key.

Initialization also reads the credential's GitHub account (`GET /user`) on
every turn and sets the global Git author to its name and
`<id>+<login>@users.noreply.github.com`, so commits in any repository link to
that account. A rejected credential stops the run with
`github_credential_rejected` before the client starts. Tokens without a user
profile, such as GitHub App installation tokens, and an unreachable API leave
the author unset and do not block the run.

Grok Build differs from the other clients in three ways:

- Grok sends its first prompt before its MCP tools load. The wrapper sends
  the task only after the session's own record (`events.jsonl`) shows the
  gateway connected with its tools; a failed tools/list fails the run.
  Delegated and interactive runs both use the native terminal, so terminal
  steering reaches the running turn. Plain runs, which have no terminal, use
  Grok's Agent Client Protocol server (`grok agent stdio`) instead.
- Grok drops every MCP tool whose name contains `__`, and every gateway tool
  does. `archestra-grok-mcp` connects Grok to the gateway over stdio and shows
  `__` as `--` in tool names.
- Grok offers the model MCP tools only through its `search_tool` and `use_tool`
  pair, so a model request would declare no gateway tool and the LLM proxy
  could deliver no remedy for a blocked call. `archestra-grok-llm` listens on
  loopback between Grok and the proxy: it declares the gateway tools the bridge
  listed (as the gateway sent them, attestation included) in place of the pair,
  shows earlier `use_tool` calls as the gateway calls they made, and turns the
  model's gateway calls back into `use_tool` calls for Grok to run. The proxy
  sees the same wire as from Hermes; Grok runs the same tools as before.
- Grok retries a refused model request once and then fails the turn, so the
  adapter waits out the proxy's own refusals before Grok sees them: a
  per-minute quota (429 `archestra_quota_exceeded`, unless the request alone
  exceeds the quota), a replica draining for a rollout (503 with
  `Retry-After`), and a proxy that does not answer. It honors `Retry-After`
  (at most 60 s per wait) and gives up after 300 s in total
  (`ARCHESTRA_GROK_LLM_RETRY_BUDGET_SECONDS`), then relays the refusal as
  before. A provider's own 429 still goes straight to Grok.
- Title, summary and suggestion calls use the Agent's model through the proxy.
  Telemetry, auto-update, remote configuration and xAI-hosted tools are off.
- A turn the model itself ended early (output limit, request limit, refusal,
  cancellation) fails with `grok_turn_failed`. A turn the provider or the CLI
  broke fails with the retriable `grok_unavailable`. A plain run whose ACP
  server sent a malformed reply fails with `grok_turn_failed` and quotes the
  reason `protocol_error` in its message.

Kimi Code differs from the other clients in these ways:

- Kimi waits for its MCP catalog before its first model request only up to
  `[mcp] startup_wait_ms` (2 s by default); the launcher raises it to the
  gateway server's 30 s startup timeout. A gateway whose initialize or
  tools/list fails is only logged, and the turn runs without the gateway's
  tools. `archestra-kimi-mcp` connects Kimi to the
  gateway over stdio, relays every message unchanged, and records the answer
  Kimi's own catalog request received. Kimi opens a new session's MCP servers
  only when the first prompt is sent, so the task is sent once the input box
  shows, and each prompt runs (a `UserPromptSubmit` hook) only when that record
  shows the catalog loaded; otherwise the run fails with `mcp_startup`.
- Kimi shows the model a gateway tool as `mcp__archestra__<tool>`, with each
  run of underscores in a name part shortened to one (`archestra_yell`), and
  shortens names longer than 64 characters with a hash. Descriptions reach the
  model unchanged, so the LLM proxy resolves each tool by its attestation
  marker; calls reach the gateway under the gateway's own names.
- Before each request Kimi shortens tool-call IDs to 64 characters. The
  proxy's signed tool-call IDs are longer, and a session's IDs share their
  first 64 characters, so shortened IDs no longer match their calls: the proxy
  withholds released results and reads applied remedies as not run. The image
  removes the limit (`patches/kimi-long-tool-call-ids.py`); the proxy restores
  the provider's own IDs before a request reaches the model.
- Agent Runtime steers by typing a message and Enter. While a turn runs, Kimi
  queues that message for the next turn and offers Ctrl-S to send it now. In a
  delegated run `archestra-kimi-tui-start` presses Ctrl-S while a turn runs, so
  the message reaches the running turn. An interactive session keeps Kimi's
  queue, and the person chooses when to steer.
- The runtime requires a Kimi Code model (the Kimi Code provider, a Kimi Code
  membership key). The provider is `type = "kimi"`, which adds Kimi's thinking
  switch. Kimi Code matches thinking support by model name only
  for its own catalog, so the launcher declares it for `k3`, `k3.1` and
  `kimi-for-coding` models; K3.1 Pro refuses a request without thinking.
- Kimi ends a turn cut off by the output limit as completed. The `Stop` hook,
  which Kimi runs before it records the turn's end, reads the last step's
  finish reason and fails such a turn with `kimi_turn_failed`. A failed turn is
  classified by the error code Kimi records: only connection errors, rate
  limits, an overloaded provider and server errors give the retriable
  `kimi_unavailable`; a rejected credential or model, an overflowing context,
  the step limit, a filtered response or a cancelled turn give
  `kimi_turn_failed`. Plain runs use print mode (`kimi -p`), which has the same
  outcomes.
- The working directory is trusted so the TUI does not stop on its folder-trust
  dialog and the repository's own `AGENTS.md` and skills load. Kimi would then
  also start the repository's MCP servers (`.mcp.json`, `.kimi-code/mcp.json`),
  with the run's credentials in their environment, so the image patches Kimi
  to read MCP servers only from its user `mcp.json`
  (`patches/kimi-user-mcp-only.py`).
- Telemetry, auto-update, the feedback survey and session titles are off. The binding header reaches the proxy through
  `KIMI_CODE_CUSTOM_HEADERS`, never through a file.

## GitHub Copilot CLI

Select **GitHub Copilot CLI** in the Agent catalog and choose a streaming,
tool-capable model under **Model Providers**. The CLI uses BYOK mode with the
Agent's temporary virtual key; inference goes through the LLM proxy and remote
tools go through the caller-scoped MCP gateway. Existing GitHub Copilot provider
connections retain their configured access and billing rules.
Other configured providers use their normal credentials and billing. The image
does not start GitHub sign-in or consume a separate CLI subscription token.

Interactive runs attach the unmodified CLI directly to the live terminal. Copilot
owns its native banner, slash commands, input editor, permission dialogs, and
follow-ups. The pod workspace is pre-trusted and local tool, path, and URL
permissions use Copilot's `--allow-all` mode, matching the other unattended coding
runtimes. Saved sessions reopen by their explicit native UUID without submitting
an extra prompt. Terminal steering uses tmux input, like the other maintained
interactive clients. In-pod updates are disabled in settings,
environment, and CLI flags; the daily update workflow opens reviewable PRs for
stable CLI releases at least seven days old and refreshes both architecture
checksums.

Delegated runs use prompt-mode JSON events and consume queued terminal or pipe
steering between completed prompts. Both modes export readable transcripts and preserve native
sessions; missing native state fails without starting a replacement session.
Detached work is outside the assignment completion contract.

The CLI otherwise continues without gateway tools after discovery errors. A
loopback inference relay waits for gateway discovery before forwarding model
requests. For the native UI, a caller-scoped gateway relay observes the CLI's
own catalog response, and the inference relay verifies that its actual model
request carries those tool names and attested descriptions. A missing, empty,
failed, or timed-out catalog fails the run. Run/session identity and runtime
binding headers are preserved on both paths. Copilot's automatic updates,
telemetry, repository/user hooks, automatic IDE connections, desktop
notifications, and GitHub-hosted remote control/export are disabled. Built-in
MCP servers remain disabled; remote tools use the caller-scoped gateway.
Managed proxy credentials are removed from native shell environments
and redacted by the CLI. Local tools receive the same unattended execution
permissions as the other maintained images; gateway policy and review gates
remain authoritative for remote tools.

The native Linux packages, `@github/copilot-linux-{x64,arm64}`, are pinned in
the Dockerfile with SHA-512 verification. The complete
unmodified package, including `LICENSE.md` and vendor notices, stays under
`/opt/copilot`. GitHub permits redistribution of unmodified copies as part of
an independently licensed application with material additional functionality;
see the [CLI license](https://github.com/github/copilot-cli/blob/main/LICENSE.md).
BYOK configuration and noninteractive operation are described in
[GitHub's documentation](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/use-byok-models)
and the pinned executable's `help providers` and `--help` output.

`tests/copilot.py` runs the real CLI with synthetic streaming model and MCP
servers, including a discovery barrier, all three recovery tools, signed call
IDs, saved-session resume, and discovery failure/timeout cases. It runs without
external network access in both native architecture image builds. Authenticated
provider and Kubernetes end-to-end validation are separate deployment checks.

The eight public catalog targets are built for development deployments and
releases. The merge queue validates the targets a change can affect, for both
native architectures (`.github/scripts/agent-image-inputs.py` decides which).
A pull request builds them only while it carries the `build-agent-images`
label: add it to try an image change before queueing. Keep native CLI versions exact and review their published package
scripts before updating them.

The daily `agent-runtime` job in `.github/workflows/update-client-versions.yml`
proposes those updates as one pull request on `automation/agent-runtime-clis`.
It runs `pnpm --dir backend update:agent-runtime-clis`, which picks each CLI's
newest stable release that has been public for 7 days, and refreshes the
OpenClaw lockfile, and labels the pull request `build-agent-images`. It does
not merge itself: merge it once the `Validate agent-*` builds pass. A new catalog target fails that script until it
is registered there. Every CLI's own update check is off in the image, so an
older session never stops on an update prompt.

Hermes no longer publishes to PyPI. The image builds a GitHub release from
source, the way upstream's own image does: Python, uv, and every package come
from the versions locked in that checkout. Its pin is a `hermes_version` and
`hermes_commit` pair, and the build fails unless the tag resolves to that commit.
