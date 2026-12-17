/**
 * `references/archestra.md` of the built-in appa-guide skill: what an OpenAPPA
 * policy looks like in Archestra. OpenAPPA's own semantics live in the
 * `references/contracts/` parts; this file holds only what Archestra adds.
 */
// white-label-ok: applyBuiltInSkillBranding rebrands bundled references at reconcile
export const ARCHESTRA_REFERENCE = `# OpenAPPA in Archestra

\`references/contracts.md\` defines what every policy field means. This file covers what Archestra adds: where the policy lives, the tool names it evaluates, its default rules, and what it cannot enforce.

## The policy document

Archestra stores one policy per organization, \`organization.appa.toml\`. With Git sync the repository owns the text: publishing opens a pull request (a merge request on GitLab), and Archestra enforces it only after merge and a successful sync. Without sync, publishing saves a local revision in the database.

The policy is the built-in environment's own, and every other environment follows it. Each other environment may also hold a policy of its own on top of it, for the tools of the MCP servers in that environment: \`[[policy.tool]]\` rules named \`<catalog>__<tool>\`, the \`[[policy.annotator]]\` entries those rules name, \`[policy.deployment] confined_results\` for its own tools, \`[aliases.mcp]\` lines that bind a rules namespace, such as a battery's, to that environment's servers, and \`include\` entries of the bundled batteries it connects for its own servers (\`batteries/<name>/appa.toml\`), which read the credentials bound for that environment. Where both rule a tool, the environment's rule wins in that environment, and an environment whose own policy holds nothing follows the policy alone. \`archestra__get_guardrails_policy\` lists the environments the user may read as \`environments\`, the built-in one first with \`isDefault: true\`. To work on the policy itself, which is the built-in environment's, call the read, validate, preview and publish tools without \`environment\`: the built-in environment's \`id\` is refused there, since it has no policy apart from the policy itself. Pass another environment's \`id\` as \`environment\` to work on that environment's own policy. Reading that takes the user's read access to the environment, and changing it takes access that lets them deploy MCP servers there; the policy itself takes the Guardrails permission alone.

Write a rule for an MCP server's tools where the server is: in the policy itself for a server of the built-in environment, and in the environment's own policy for a server of any other environment. Bind a battery to a server the same way, with an \`[aliases.mcp]\` line in the policy itself or in that environment's own policy. Every other environment follows the policy, so a rule named \`<catalog>__<tool>\` written there also rules that tool on a server of the same name in another environment, unless that environment's own policy has a rule for the tool: say so when such a server exists. The policy also holds what only it can hold: the catch-all, the batteries it includes, authorities, sanitizers, shared annotators, and the rules for platform and client tools.

The document's \`[policy] version = 2\` names the format. The API \`revision\` is a separate save number that prevents overwriting concurrent edits. Change a saved policy with \`edits\` that name only the text you replace; send the complete text only for a first policy or a full rewrite. Merge rules into the existing document and never add a second \`[policy]\` header.

The supported format is \`[policy]\`, \`[policy.deployment]\`, \`[externals]\`, and battery declarations. \`externals.max_body_bytes\` accepts a positive integer of bytes, not a size string such as \`70MB\`; omit it to inherit \`ARCHESTRA_API_BODY_LIMIT\`. One value caps both external helper responses and tool results, without changing the proxy HTTP request limit; oversized tool results are withheld.

## Tool names

A rule can use the name a client sends or the canonical ID \`<family>/<namespace>/<tool>\`. Names are case-sensitive; match the name Archestra evaluates, not another client's spelling.

- MCP tools: \`<catalog>__<tool>\`, canonical \`mcp/<catalog>/<tool>\`. Archestra splits a name at its last \`__\`; when the catalog or tool name contains another \`__\`, the name is evaluated as \`host/archestra/<full name>\` instead. Write rules with the exact name from the inventory rather than a derived canonical ID.
- MCP servers by environment: two environments can each hold a server of one name, and every call is ruled in one environment: its MCP gateway's, or the built-in one when its agent is in none. A rule named \`<catalog>__<tool>\` in an environment's own policy rules the tool on that environment's server alone and wins there over the policy's rule for the same tool; the policy's rules cover the server's other tools. The same name in the policy itself rules the tool on the built-in environment's server of that name, and on the server of that name in every other environment. \`archestra__inspect_guardrails_server\` gives the environment a server is in as \`mcpServer.environment\`, with \`isDefault: true\` for the built-in one, and the name its tools carry in rules as \`mcpServer.ruleName\`.
- Platform tools: \`archestra__<name>\`, canonical \`mcp/<prefix>/<name>\` with the deployment's tool prefix, which white-labeling changes; the \`archestra\` battery's \`mcp/archestra/<name>\` rules reach them through \`[aliases.mcp]\`. \`archestra__execute_remedy_plan\` is \`appa/execute_remedy_plan\`, and \`archestra__yell\` is \`mcp/appa/yell\`. Never declare \`read_peer_message\`: Archestra writes its rule.
- A name without \`__\` is a native client tool, canonical \`host/archestra/<name>\`. Native tools never appear in an MCP inventory. Claude Code sends \`Bash\`, \`Read\`, \`Write\`, \`Edit\`, \`Grep\`, \`Task\`, and \`Agent\`; OpenCode's spawn tool is lowercase \`task\`; Codex, and the ChatGPT desktop app's Work and Codex tabs, send \`exec_command\` and \`spawn_agent\`; the Copilot CLI sends \`bash\`, \`view\`, \`create\`, \`edit\`, \`grep\`, \`glob\`, \`web_fetch\` and lowercase \`task\`; Grok sends \`read_file\` and normalizes its shell, edit, write, grep, web search, plan, todo and subagent tools onto Claude Code's names. OpenAPPA's own Claude Code install names them \`host/claude-code/<Name>\`. A root rule spelled that way matches nothing here; a battery's rules spelled that way govern \`host/archestra/<Name>\` when \`[aliases.host]\` binds \`claude-code = ["archestra"]\`, as the default policy does for the \`claude-code\` battery. Shell, file and web rules live in the \`coding\` battery under canonical \`tool/coding/<tool>\` ids: \`claude-code\`'s \`[aliases.tool.coding]\` maps them onto Claude Code's tools, and Archestra's default \`[aliases.tool.coding]\` targets (written in \`initialPolicy()\` and filled in at composition time whenever \`coding\` is active and \`claude-code\` binds \`"archestra"\`) map them onto Codex's \`exec_command\`, \`shell\` and \`web_search\`, OpenCode's and Kilo Code's \`bash\`, \`background_process\`, \`read\`, \`notebook_read\`, \`write\`, \`edit\`, \`notebook_edit\`, \`grep\`, \`webfetch\` and \`websearch\`, Claude Desktop Cowork's \`mcp__workspace__bash\` and \`mcp__workspace__web_fetch\`, Kimi Code's \`FetchURL\` and \`SearchWeb\`, Copilot CLI's \`view\`, \`create\`, \`edit\` and \`web_fetch\`, and Grok's \`read_file\`. Kimi Code's other tools carry Claude Code's names; its \`Read\`, \`Write\` and \`Edit\` name the file \`path\`, which the proxy also evaluates as \`file_path\`, and Copilot CLI's \`view\` and \`create\` \`path\` is likewise evaluated as \`file_path\` while its \`edit\` \`path\` is evaluated as \`filePath\`. To cover another client's spelling of those tools, add a target to the root's \`[aliases.tool.coding]\` instead of copying rules. A root \`host/archestra/<Name>\` rule takes precedence over that battery rule. Session-local client built-ins (\`todowrite\`, \`todoread\`, \`update_plan\`, \`glob\`, \`lsp\`, \`skill\`, \`question\`, \`request_user_input\`, \`ask_user\`, \`ask_user_question\`, \`pi_ask_user\`, \`plan_enter\`, \`plan_exit\`, \`open_plan\`, \`cron_create\`, \`cron_delete\`, \`cron_list\`, \`schedule_wakeup\`, \`cancel_wakeup\`, \`list_mcp_resources\`, \`list_mcp_resource_templates\`, \`suggest\`, \`chart\`, \`goal\`, \`goal_report\`, \`agent_manager_models\`, \`mcp__ccd_turn__wrap_up\`, and \`mcp__ccd_turn__update_plan\`) and non-executing \`background_process\` actions (\`list\`, \`status\`, \`logs\`, \`stop\`) likewise receive empty-delta defaults (and \`read_mcp_resource\` receives \`delta = { trust = "suspicious" }\`) at composition time when \`claude-code\` is active and binds \`"archestra"\`; when \`policy.deployment.context_control = true\` and the root already gives an unconditional empty-delta rule to a governed subagent launch tool, missing client subagent tools (\`Agent\`, \`Task\`, \`Workflow\`, \`AgentSwarm\`, \`spawn_agent\`, \`wait_agent\`, \`list_agents\`, \`close_agent\`, \`interrupt_agent\`, \`task\`, \`read_agent\`, \`spawn_subagent\`) are filled in the same way, so declare an explicit \`host/archestra/<name>\` rule (for example \`annotator = "archestra.llm-annotator"\` or \`requires = ...\`) or \`[aliases.tool.*]\` mapping to override one rather than deleting the shipped rule. Before you add or keep one for a client built-in, compare it with the battery rule it shadows, and drop it when the battery already covers the tool, unless the operator asked for that override.
- \`archestra__run_command\` runs a command in the Archestra chat sandbox. It is not a client's shell: a rule on it does not govern Claude Code's \`Bash\`, and the reverse.
- Command tools such as \`Bash\`, \`shell\`, \`exec_command\`, and \`run_command\` may send the command as \`command\` or \`cmd\`; the proxy aliases the two, so a selector on \`command\` matches either.
- \`archestra__run_tool\` needs no rule: a call is evaluated as the target tool it runs.

## Default rules

The starting policy routes unlisted tools to the \`archestra.llm-annotator\` catch-all. It asks the OpenAPPA annotator model, which is the organization's default model unless Guardrails settings pick another. The model may rank the call \`suspicious\` and limit its audience to \`self\` or \`internal\`:

\`\`\`toml
[[policy.annotator]]
name = "archestra.llm-annotator"
builtin = "archestra"
ranks = ["suspicious", "trusted"]
audiences = ["self", "internal"]
marks = []
effects = []

[[policy.tool]]
name = "*"
annotator = "archestra.llm-annotator"
\`\`\`

Without a configured model the catch-all cannot answer, and an unlisted call is refused. To let unlisted tools run without restrictions, route \`*\` to the declared \`noop\` annotator instead, and keep its \`[externals.annotators.noop]\` URL. The starting policy also includes the \`claude-code\` battery for client built-ins, and re-declares its two shell annotators with \`builtin = "archestra"\` so the annotator model answers them instead of a local \`claude\` process. It declares the \`archestra.run-command\` annotator (\`builtin = "archestra"\`) and routes \`archestra__run_command\` to it, so the annotator model ranks each sandbox command \`suspicious\` or \`trusted\`. Explicit rules take precedence over the catch-all, and the first matching rule for a tool applies, so put a narrow rule with an argument selector before the broad rule for the same tool.

For an annotator that judges calls touching a GitHub repository, list \`@github:repo/$owner/$repo/collaborators\` in its \`audiences\` so it can answer with the repository's readers instead of \`internal\`. Every tool routed to it then needs \`owner\` and \`repo\` string arguments, so never add it to the catch-all or to a \`Bash\` annotator; cover GitHub's MCP tools with the \`github\` battery.

A rule declares either \`annotator\` or static fields such as \`requires\`, never both. A static selector rule placed before an annotated rule replaces the annotator's whole contract for the calls it matches: \`delta\` states what the matched command returns, and \`requires\` what it may send. A read that only names a repository, ref, or path needs no audience requirement. \`requires.trust\` belongs on sends, writes that people read, publishes, and running fetched code, never on a read, list, or search.

\`requires = { attention = ["blocked"] }\` denies every matching call with no remedy. Use it only for an action that has no safe form, where no sanitizer could make the flow safe. When the operator asks to block \`archestra__run_command\` outright, replace its annotator rule with \`delta = {}\` and that \`requires\`.

Without the catch-all, keep the \`archestra\` battery included so agents can still find tools, load skills, and change the policy.

## Batteries

A battery is declared in the policy itself. \`include\` names it, either \`batteries/<name>/appa.toml\` for a bundled battery or \`batteries/<name>@sha256-<hash>/appa.toml\` for an uploaded package. \`[aliases.mcp]\` points each battery namespace at an installed server's tool prefixes:

\`\`\`toml
include = ["batteries/github/appa.toml"]

[aliases.mcp]
github = ["github_prod"]
\`\`\`

Each credential variable a battery reads is bound to a runtime credential key with \`archestra__bind_guardrails_credential\`, for example \`{ "variable": "APPA_PROVIDER_GITHUB_TOKEN", "key": "github-token" }\`. The binding lives outside the policy text and never holds the value, only the key. For now the policy text may not name credentials: validation refuses a \`[credentials]\` line and a \`token_env\` in the policy's own \`[externals]\`.

A battery governs calls only when \`effective.batteries\` marks it \`active\`. Removing its \`include\` entry turns it off.

## Approvals and remedies

The default \`human-approval\` authority covers every attention mark but \`blocked\`, data below \`trusted\`, and a missing \`public\` audience. Require \`human-approval\` for potentially destructive actions or publishing/sharing outside the company; do not add it to every tool call.

An approval needs an authority whose permits cover the requirement, and a review channel. Do not invent an authority. When a ruling offers a remedy, call \`archestra__execute_remedy_plan\` with the exact \`offer_id\`; it requests the review itself when the policy requires one, or returns the review to ask with \`archestra__ask_user\`.

## Subagent returns

Claude Code, Codex, and OpenCode can protect native CLI subagent returns through the Archestra proxy. A child inherits its parent's restrictions, but its tool-call rules do not by themselves protect the answer it sends back. The parent chooses a return contract before spawning the child, or decides on a foreground child's answer once the child stops. The proxy withholds the child's final answer, including a tool-free answer, until OpenAPPA admits it. An available output sanitizer can replace it with an approved summary. If verification fails, the return stays blocked.

\`[policy.deployment] context_control = true\` declares that the integration controls child context and returns. It alone does not create a return contract, an output sanitizer, or a secure client. Before proposing return protection, check the exact client and the actual policy. Confirm that the parent can choose a return contract before spawn and that the proxy can deliver it to the child before inference. If the proxy refuses a session because it cannot deliver that contract, report the limitation. Confirm the deployment can issue signed lineage and verify returns against the durable child crossing without reading or exposing signing secrets. If you cannot verify these conditions, report them as unavailable.

This protection is for native CLI subagents. Loading a skill runs in the current session, not a child. A delegation to another agent in Archestra Chat can name a \`return_schema\` on the delegating call itself; the answer is then attested against that schema. A subagent that runs while its parent waits (a delegation that runs in Archestra, or a Claude Code \`Agent\` call without \`run_in_background\`) needs no declaration: it reads under its own limits, an answer that would not narrow the parent crosses as is, and one that would reaches the parent as a notice to accept or discard. A background subagent, or one started from inside another subagent, is blocked until the agent picks how its answer comes back: as spoken at a label, attested against a schema, or no return at all for a subagent that works through tools. The agent declares that with \`archestra__execute_remedy_plan\` right before the call, or takes the matching offer from the block. The trusted client and executor must isolate raw child transcripts and control artifacts from model tools. Proxy checks for known transcript paths are defense in depth, not a shell or filesystem sandbox. Do not propose live reads of private transcripts to test the boundary.

## The deployment hint

\`[policy.deployment] hint\` is the operator's statement about the deployment, which every model annotator reads. The starting policy states that this deployment's own host is first-party, so an annotator does not treat fetching a link one of its tools returned as sending data to a third party. A saved policy keeps the hint it was saved with and gains none later. When \`suggestedDeploymentHint\` from \`archestra__get_guardrails_policy\` is not null and the policy's \`[policy.deployment]\` has no \`hint\`, propose adding it as \`hint = <that text as a TOML string>\` under that table, adding the \`[policy.deployment]\` table when the policy has none. Keep an existing hint unless the operator asks to change it, and do not add a hint that names a host the operator has not confirmed as the organization's own.

## Provider-hosted tools

Known provider-hosted declarations, including Claude's advisor, run inside the model provider. OpenAPPA accepts them but cannot check each call before it executes. Unknown tool types and client-run types without a call gate are refused instead of assumed hosted. OpenAI Responses web search is different: its result can be withheld and ruled on before the client receives it. Azure Responses hosted web search is refused because its result cannot be withheld. Deferred tools are governed: \`tool_search\` declarations, Anthropic's provider-run tool-search types and \`defer_loading\` tools are accepted. A call to a tool the request does not declare, because the client has not loaded it, is refused with the instruction to search for it and call it again.

No policy setting refuses all provider-hosted declarations with a signed offer to call a client-side counterpart. A hosted declaration arrives before the provider chooses a call or its arguments, so a tool rule cannot provide that substitute. If the operator requires this boundary, identify the client and provider tools and report it as unsupported. Do not add a rule that claims to protect provider-side execution.

## Reading a trajectory

A yell's archive is a gzipped JSON file attached to the chat as \`openappa-yell-<id>.json.gz\`. The copy shown inline is cut short and usually ends before the trajectory, so read the file. The archive holds no prompts, tool arguments, or tool outputs. It shows which calls happened, in what order, and how the policy ruled.

1. Find the file: run \`ls /home/sandbox/attachments/\` with \`archestra__run_command\`. If the archive is missing, copy it in with \`archestra__upload_file\`, using source \`{"type":"chat_attachment","filename":"openappa-yell-<id>.json.gz"}\`.
2. Never print the whole file. Most of it is the policy, under \`runtime\`. Query the part you need with jq, where FILE is the path from step 1:
   - Layout: \`gunzip -c FILE | jq '.trajectory | keys'\`
   - Every fact in order, with its kind and tool: \`gunzip -c FILE | jq -r '.trajectory.facts[] | .seq as $s | .fact | to_entries[0] | "\\($s) \\(.key) \\(.value.tool? // "")"'\`
   - One fact in full: \`gunzip -c FILE | jq '.trajectory.facts[] | select(.seq == 42)'\`
3. The parts of \`trajectory\`:
   - \`branches\` lists the trajectories in the report. The one with \`yelling: true\` raised the yell.
   - \`trust_chain\` lists the trust ranks, lowest first.
   - \`facts\` is the policy engine's log, ordered by \`seq\`. Each fact has one key, which is its kind. DispatchOpened starts a tool call and names the tool. DispatchSucceeded and DispatchClosed end it. Ruling and Denial are policy decisions.
   - \`runtime_events\` lists runtime events, ordered by \`seq\`, with the time in \`at\`.
   - A report about another session, such as a failed subagent the reporter investigated, also has \`subject\`: that session's trajectory, with the same parts. Read it first, with the same queries on \`.subject\`.
4. Check what is missing before you conclude. \`truncated_before_seq\` means older facts were left out. \`omitted_reason\` means the report has no trajectory. A tool that appears in no fact and no runtime event was not attempted in the recorded range.
5. A name can appear as a token such as \`tool-3\`. A token stands for the same thing everywhere in one report and means nothing in another report.
6. Without \`archestra__run_command\`, say that you cannot open the archive. Ask the operator to download it from the Guardrails log and paste the facts to check. Do not guess what the trajectory holds.
`;
