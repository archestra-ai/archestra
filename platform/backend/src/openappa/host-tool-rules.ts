import { stringify as stringifyToml } from "smol-toml";
import logger from "@/logging";
import { asRecord, parsePolicyToml, toolEntries } from "./policy-text";

/**
 * The composed document with an empty rule for each tool the host itself
 * serves, unless a rule already names it.
 *
 * - `mcp/appa/yell`: the runtime rules a proxied `yell` under a name no
 *   battery declares. Without its own rule, `yell` falls to the catch-all: an
 *   annotator there must answer before the report runs, and a policy with no
 *   catch-all refuses it. `yell` is how a stuck session reaches a person.
 * - `mcp/<server>/read_peer_message`, under the deployment's (possibly
 *   white-labeled) server name: the runtime admits a peer read only through an
 *   exact rule with an empty `delta`, so the reader receives the message under
 *   the label its sender captured.
 *
 * The rules are part of the composition, so every process dispatches the same
 * bytes for it. A rule the organization wrote stands. When the runtime refuses
 * an added rule, the composition is kept without it.
 */
export async function withHostToolRules(params: {
  composed: string;
  serverName: string;
  validate: (text: string) => Promise<string[]>;
}): Promise<string> {
  let text = params.composed;
  // Yell comes last, so it is prepended last and stays the document's first rule.
  for (const tool of [
    `mcp/${params.serverName}/read_peer_message`,
    "mcp/appa/yell",
  ]) {
    text = await withEmptyRule({
      composed: text,
      tool,
      validate: params.validate,
    });
  }
  return text;
}

/**
 * The root document with any missing `[aliases.tool.coding]` targets for
 * supported client built-ins (`host/archestra/<name>`) filled in before
 * composition, when the deployment composes an active `coding` battery and
 * binds `claude-code` onto `"archestra"`.
 *
 * Organizations that saved a policy revision before a new client or client tool
 * spelling shipped still govern client built-ins through `coding` +
 * `claude-code`, without rewriting their stored `organization.appa.toml`. Any
 * target name the root or an included battery already maps is left untouched,
 * and explicit root `[[policy.tool]]` rules still take precedence over the
 * battery rules these aliases bind.
 */
export function withHostClientCodingAliases(params: {
  root: string;
  batteries: ReadonlyArray<{
    name: string;
    policy: string;
    targetPolicy?: string;
  }>;
}): string {
  const codingActive = params.batteries.some(
    (battery) =>
      battery.name === CODING_BATTERY &&
      (toolEntries(battery.policy).length > 0 ||
        (battery.targetPolicy !== undefined &&
          toolEntries(battery.targetPolicy).length > 0)),
  );
  if (!codingActive) return params.root;

  const document = parsePolicyToml(params.root);
  if (!document) return params.root;

  const aliases = asRecord(document.aliases);
  const hostAliases = asRecord(aliases?.host);
  const claudeCodeHosts = hostAliases?.[CLAUDE_CODE_BATTERY];
  if (
    !Array.isArray(claudeCodeHosts) ||
    !claudeCodeHosts.includes(ARCHESTRA_HOST_TARGET)
  ) {
    return params.root;
  }

  const mapped = mappedToolNames(document, hostAliases, params.batteries);
  const additions = Object.entries(HOST_CLIENT_CODING_ALIASES)
    .map(
      ([canonical, targets]) =>
        [
          canonical,
          targets.filter((target) => !mapped.has(target.name)),
        ] as const,
    )
    .filter(([, missing]) => missing.length > 0);
  if (additions.length === 0) return params.root;

  const nextAliases = aliases ?? {};
  document.aliases = nextAliases;
  const toolAliases = asRecord(nextAliases.tool) ?? {};
  if (nextAliases.tool !== undefined && !asRecord(nextAliases.tool))
    return params.root;
  nextAliases.tool = toolAliases;
  const codingAliases = asRecord(toolAliases[CODING_BATTERY]) ?? {};
  if (
    toolAliases[CODING_BATTERY] !== undefined &&
    !asRecord(toolAliases[CODING_BATTERY])
  ) {
    return params.root;
  }
  toolAliases[CODING_BATTERY] = codingAliases;

  for (const [canonical, missing] of additions) {
    const current = codingAliases[canonical];
    if (current !== undefined && !Array.isArray(current)) return params.root;
    codingAliases[canonical] = [
      ...(Array.isArray(current) ? current : []),
      ...missing.map(toTomlAliasEntry),
    ];
  }
  return stringifyToml(document);
}

/**
 * The root document with empty-delta `[[policy.tool]]` rules filled in for
 * supported client session-local and governed-subagent built-ins
 * (`host/archestra/<name>`) when an active `claude-code` battery is bound onto
 * `"archestra"`.
 *
 * `claude-code` declares PascalCase rules (`TodoWrite`, `Glob`, `LSP`, `Skill`,
 * `AskUserQuestion`, `EnterPlanMode`, `ExitPlanMode`, `CronCreate`,
 * `CronDelete`, `CronList`, `ScheduleWakeup`) for tools whose inputs and
 * results stay inside the session's trust boundary. Other supported clients
 * (OpenCode, Kilo Code, Codex, Copilot CLI, Grok, Claude Desktop, Pi) spell
 * those session-local tools and governed subagent launchers in lowercase or
 * snake_case. Supplying missing rules before composition keeps earlier saved
 * policy revisions from routing routine session-local calls such as `todowrite`
 * to the catch-all model annotator, while leaving any tool the operator or an
 * included battery already named untouched.
 */
export function withHostClientToolRules(params: {
  root: string;
  batteries: ReadonlyArray<{
    name: string;
    policy: string;
    targetPolicy?: string;
  }>;
}): string {
  const claudeCodeActive = params.batteries.some(
    (battery) =>
      battery.name === CLAUDE_CODE_BATTERY &&
      (toolEntries(battery.policy).length > 0 ||
        (battery.targetPolicy !== undefined &&
          toolEntries(battery.targetPolicy).length > 0)),
  );
  if (!claudeCodeActive) return params.root;

  const document = parsePolicyToml(params.root);
  const policy = asRecord(document?.policy);
  if (!document || !policy) return params.root;
  if (policy.tool !== undefined && !Array.isArray(policy.tool)) {
    return params.root;
  }

  const hostAliases = asRecord(asRecord(document.aliases)?.host);
  const claudeCodeHosts = hostAliases?.[CLAUDE_CODE_BATTERY];
  if (
    !Array.isArray(claudeCodeHosts) ||
    !claudeCodeHosts.includes(ARCHESTRA_HOST_TARGET)
  ) {
    return params.root;
  }

  const ruled = ruledHostArchestraTools(
    params.root,
    hostAliases,
    params.batteries,
  );
  const missing = HOST_CLIENT_EMPTY_TOOL_NAMES.map(
    (tool) => `host/${ARCHESTRA_HOST_TARGET}/${tool}`,
  ).filter((target) => !ruled.has(target));
  if (missing.length === 0) return params.root;

  const existing = Array.isArray(policy.tool) ? [...policy.tool] : [];
  const additions = missing.map((name) => ({ name, delta: {} }));
  const catchAllIndex = existing.findIndex(
    (entry) => asRecord(entry)?.name === "*",
  );
  if (catchAllIndex === -1) {
    policy.tool = [...existing, ...additions];
  } else {
    policy.tool = [
      ...existing.slice(0, catchAllIndex),
      ...additions,
      ...existing.slice(catchAllIndex),
    ];
  }
  return stringifyToml(document);
}

/**
 * Renders the session-local client built-in `[[policy.tool]]` rules for
 * `initialPolicy()`, from the same list `withHostClientToolRules` supplies to
 * earlier saved revisions.
 */
export function formatHostClientSessionToolRules(): string {
  return HOST_CLIENT_SESSION_LOCAL_TOOL_NAMES.map(
    (tool) => `[[policy.tool]]
name = "host/${ARCHESTRA_HOST_TARGET}/${tool}"
delta = {}`,
  ).join("\n\n");
}

/**
 * Renders `[aliases.tool.coding]` for `initialPolicy()`, from the same target
 * table `withHostClientCodingAliases` supplies to earlier saved revisions.
 */
export function formatHostClientCodingAliases(): string {
  const lines = [`[aliases.tool.${CODING_BATTERY}]`];
  for (const [canonical, targets] of Object.entries(
    HOST_CLIENT_CODING_ALIASES,
  )) {
    if (targets.length === 1) {
      lines.push(`${canonical} = [${formatInlineAliasEntry(targets[0])}]`);
      continue;
    }
    lines.push(`${canonical} = [`);
    for (const target of targets) {
      lines.push(`  ${formatInlineAliasEntry(target)},`);
    }
    lines.push("]");
  }
  return lines.join("\n");
}

// ===

const CODING_BATTERY = "coding";
const CLAUDE_CODE_BATTERY = "claude-code";
const ARCHESTRA_HOST_TARGET = "archestra";

type HostCodingToolAlias = {
  readonly name: string;
  readonly args?: Readonly<Record<string, string>>;
  readonly confined?: boolean;
};

const HOST_CLIENT_CODING_ALIASES: Readonly<
  Record<string, readonly HostCodingToolAlias[]>
> = {
  shell: [
    { name: "host/archestra/exec_command", args: { command: "cmd" } },
    { name: "host/archestra/shell", args: { command: "command" } },
    { name: "host/archestra/Shell", args: { command: "command" } },
    { name: "host/archestra/bash", args: { command: "command" } },
    {
      name: "host/archestra/mcp__workspace__bash",
      args: { command: "command" },
      confined: true,
    },
  ],
  read_file: [
    { name: "host/archestra/read", args: { file_path: "filePath" } },
    { name: "host/archestra/read_file", args: { file_path: "target_file" } },
    { name: "host/archestra/view", args: { file_path: "file_path" } },
  ],
  search_files: [{ name: "host/archestra/grep", args: { path: "path" } }],
  write_file: [
    { name: "host/archestra/write", args: { file_path: "filePath" } },
    { name: "host/archestra/create", args: { file_path: "file_path" } },
  ],
  edit_file: [
    { name: "host/archestra/edit", args: { file_path: "filePath" } },
    { name: "host/archestra/StrReplace", args: { file_path: "file_path" } },
  ],
  fetch_url: [
    { name: "host/archestra/webfetch", args: { url: "url" } },
    {
      name: "host/archestra/mcp__workspace__web_fetch",
      args: { url: "url" },
    },
    { name: "host/archestra/FetchURL", args: { url: "url" } },
    { name: "host/archestra/web_fetch", args: { url: "url" } },
  ],
  web_search: [
    { name: "host/archestra/websearch" },
    { name: "host/archestra/web_search" },
    { name: "host/archestra/SearchWeb" },
  ],
};

/**
 * Client session-local built-ins whose inputs and results stay inside the
 * session's trust boundary (the OpenCode, Kilo Code, Codex, Copilot CLI, Grok
 * and Pi counterparts to `claude-code`'s `TodoWrite`, `Glob`, `LSP`, `Skill`,
 * `AskUserQuestion`, `EnterPlanMode`, `ExitPlanMode`, `CronCreate`,
 * `CronDelete`, `CronList` and `ScheduleWakeup`).
 */
const HOST_CLIENT_SESSION_LOCAL_TOOL_NAMES = [
  "todowrite",
  "todoread",
  "update_plan",
  "glob",
  "lsp",
  "skill",
  "question",
  "request_user_input",
  "ask_user",
  "ask_user_question",
  "pi_ask_user",
  "plan_enter",
  "plan_exit",
  "cron_create",
  "cron_delete",
  "cron_list",
  "schedule_wakeup",
  "cancel_wakeup",
] as const;

/**
 * Every `host/archestra/<name>` empty-delta client built-in rule shipped in
 * `initialPolicy()`, including governed subagent launch/wait tools and Claude
 * Desktop turn UI tools, so saved revisions predating any of them stay covered.
 */
const HOST_CLIENT_EMPTY_TOOL_NAMES = [
  "Agent",
  "Task",
  "Workflow",
  "AgentSwarm",
  "spawn_agent",
  "wait_agent",
  "list_agents",
  "close_agent",
  "interrupt_agent",
  "task",
  "read_agent",
  "spawn_subagent",
  "mcp__ccd_turn__wrap_up",
  "mcp__ccd_turn__update_plan",
  ...HOST_CLIENT_SESSION_LOCAL_TOOL_NAMES,
] as const;

function mappedToolNames(
  rootDocument: Record<string, unknown>,
  hostAliases: Record<string, unknown> | null,
  batteries: ReadonlyArray<{
    name: string;
    policy: string;
    targetPolicy?: string;
  }>,
): Set<string> {
  const mapped = new Set<string>();
  collectToolAliasNames(asRecord(asRecord(rootDocument.aliases)?.tool), (raw) =>
    mapped.add(raw),
  );
  for (const battery of batteries) {
    for (const policy of [battery.targetPolicy, battery.policy]) {
      if (!policy) continue;
      const parsed = parsePolicyToml(policy);
      collectToolAliasNames(
        asRecord(asRecord(parsed?.aliases)?.tool),
        (raw) => {
          mapped.add(raw);
          const hostMatch = /^host\/([^/]+)\/(.+)$/.exec(raw);
          if (!hostMatch) return;
          const [, sourceHost, tool] = hostMatch;
          const targets = hostAliases?.[sourceHost];
          if (!Array.isArray(targets)) return;
          for (const target of targets) {
            if (typeof target === "string")
              mapped.add(`host/${target}/${tool}`);
          }
        },
      );
    }
  }
  return mapped;
}

function ruledHostArchestraTools(
  rootContent: string,
  hostAliases: Record<string, unknown> | null,
  batteries: ReadonlyArray<{
    name: string;
    policy: string;
    targetPolicy?: string;
  }>,
): Set<string> {
  const ruled = new Set<string>();
  for (const entry of toolEntries(rootContent)) {
    const canonical = canonicalHostArchestraRuleTarget(entry.name);
    if (canonical) ruled.add(canonical);
  }
  for (const battery of batteries) {
    for (const policy of [battery.targetPolicy, battery.policy]) {
      if (!policy) continue;
      for (const entry of toolEntries(policy)) {
        const base = stripRuleSelector(entry.name);
        const direct = canonicalHostArchestraRuleTarget(base);
        if (direct) ruled.add(direct);
        const hostMatch = /^host\/([^/]+)\/(.+)$/.exec(base);
        if (!hostMatch) continue;
        const [, sourceHost, tool] = hostMatch;
        const targets = hostAliases?.[sourceHost];
        if (!Array.isArray(targets)) continue;
        for (const target of targets) {
          if (target === ARCHESTRA_HOST_TARGET) {
            ruled.add(`host/${ARCHESTRA_HOST_TARGET}/${tool}`);
          }
        }
      }
    }
  }
  return ruled;
}

function stripRuleSelector(name: string): string {
  const open = name.indexOf("(");
  return open === -1 ? name : name.slice(0, open);
}

function canonicalHostArchestraRuleTarget(name: string): string | null {
  const base = stripRuleSelector(name);
  if (base === "*") return null;
  if (base.startsWith(`host/${ARCHESTRA_HOST_TARGET}/`)) return base;
  if (base.startsWith("builtin:")) {
    return `host/${ARCHESTRA_HOST_TARGET}/${base.slice("builtin:".length)}`;
  }
  if (
    !base.includes("/") &&
    (!base.includes("__") || base.indexOf("__") !== base.lastIndexOf("__"))
  ) {
    return `host/${ARCHESTRA_HOST_TARGET}/${base}`;
  }
  return null;
}

function collectToolAliasNames(
  toolAliases: Record<string, unknown> | null,
  visit: (name: string) => void,
): void {
  if (!toolAliases) return;
  for (const namespaceTable of Object.values(toolAliases)) {
    const record = asRecord(namespaceTable);
    if (!record) continue;
    for (const entries of Object.values(record)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (typeof entry === "string") {
          visit(entry);
          continue;
        }
        const name = asRecord(entry)?.name;
        if (typeof name === "string") visit(name);
      }
    }
  }
}

function toTomlAliasEntry(entry: HostCodingToolAlias): Record<string, unknown> {
  return {
    name: entry.name,
    ...(entry.args ? { args: { ...entry.args } } : {}),
    ...(entry.confined !== undefined ? { confined: entry.confined } : {}),
  };
}

function formatInlineAliasEntry(entry: HostCodingToolAlias): string {
  const fields = [`name = ${JSON.stringify(entry.name)}`];
  if (entry.args) {
    const args = Object.entries(entry.args)
      .map(([key, value]) => `${key} = ${JSON.stringify(value)}`)
      .join(", ");
    fields.push(`args = { ${args} }`);
  }
  if (entry.confined !== undefined) {
    fields.push(`confined = ${entry.confined}`);
  }
  return `{ ${fields.join(", ")} }`;
}

async function withEmptyRule(params: {
  composed: string;
  tool: string;
  validate: (text: string) => Promise<string[]>;
}): Promise<string> {
  const { composed, tool } = params;
  if (toolEntries(composed).some((entry) => entry.name === tool))
    return composed;
  const document = parsePolicyToml(composed);
  const policy = asRecord(document?.policy);
  if (!document || !policy) return composed;
  // An exact name beats the catch-all wherever it is declared; first, it would
  // also win under a resolver that took the first match.
  policy.tool = [
    { name: tool, delta: {} },
    ...(Array.isArray(policy.tool) ? policy.tool : []),
  ];
  const text = stringifyToml(document);
  const errors = await params.validate(text);
  if (errors.length === 0) return text;
  logger.warn(
    { errors, tool },
    "OpenAPPA refused an empty host tool rule; the composition keeps no rule for it",
  );
  return composed;
}
