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
 * The root document with default `[[policy.tool]]` rules filled in for
 * supported client built-ins (`host/archestra/<name>`) when an active
 * `claude-code` battery is bound onto `"archestra"`:
 *
 * - Session-local built-ins (`todowrite`, `glob`, `lsp`, `skill`, `question`,
 *   `open_plan`, `suggest`, `chart`, `goal`, `goal_report`, etc.): empty-delta
 *   rules matching `claude-code`'s PascalCase counterparts.
 * - `read_mcp_resource`: `delta = { trust = "suspicious" }`, matching
 *   `claude-code`'s `ReadMcpResourceTool`.
 * - `background_process` non-executing management actions (`list`, `status`,
 *   `logs`, `stop`): selector-scoped empty-delta rules ahead of the aliased
 *   `tool/coding/shell` rule (while `start`, `monitor`, and `restart` continue
 *   through `tool/coding/shell` so executing or re-executing commands remains
 *   governed against the trajectory's current label).
 * - Subagent launch and lifecycle tools (`Agent`, `Task`, `Workflow`,
 *   `AgentSwarm`, `spawn_agent`, `task`, `spawn_subagent`, `wait_agent`,
 *   `list_agents`, `close_agent`, `interrupt_agent`, `read_agent`): backfilled
 *   only when the root sets `[policy.deployment] context_control = true` AND
 *   already declares at least one bare empty-delta rule for a governed
 *   subagent launch tool, so an organization that opted out of subagents or
 *   disabled context control keeps that posture.
 *
 * Any tool the operator or an included battery already names or aliases is
 * left untouched (explicit rules and `[aliases.tool.*]` mappings always win).
 */
export function withHostClientToolRules(params: {
  root: string;
  batteries: ReadonlyArray<{
    name: string;
    policy: string;
    targetPolicy?: string;
  }>;
  /**
   * The root document before `withHostClientCodingAliases` ran, when the
   * caller chained both helpers. Lets `background_process` management defaults
   * distinguish the auto-injected `coding.shell` alias from an operator's own
   * explicit alias or battery contract.
   */
  originalRoot?: string;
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

  const rootEntries = toolEntries(params.root);
  const ruled = ruledHostArchestraTools({
    rootEntries,
    rootDocument: document,
    hostAliases,
    batteries: params.batteries,
  });

  const additions: Array<{ name: string; delta: Record<string, unknown> }> = [];

  // Posture-gated subagent parity: only backfill when context_control is on
  // and the root already grants an unconditional empty-delta rule to at least
  // one governed subagent launch tool.
  if (hasGovernedSubagentPosture(policy, rootEntries)) {
    for (const tool of HOST_CLIENT_SUBAGENT_TOOL_NAMES) {
      const target = `host/${ARCHESTRA_HOST_TARGET}/${tool}`;
      if (!ruled.has(target)) {
        additions.push({ name: target, delta: {} });
      }
    }
  }

  for (const tool of HOST_CLIENT_SESSION_LOCAL_TOOL_NAMES) {
    const target = `host/${ARCHESTRA_HOST_TARGET}/${tool}`;
    if (!ruled.has(target)) {
      additions.push({ name: target, delta: {} });
    }
  }

  for (const rule of HOST_CLIENT_TAINTED_TOOL_RULES) {
    const target = `host/${ARCHESTRA_HOST_TARGET}/${rule.tool}`;
    if (!ruled.has(target)) {
      additions.push({ name: target, delta: { ...rule.delta } });
    }
  }

  // Selector-scoped safe management actions for background_process. Skip if
  // the original root or any active battery already governs background_process
  // via a bare rule, a non-exact selector rule (e.g. `action:*`, `action:log*`,
  // or a custom argument selector), a battery rule, or an explicit
  // `[aliases.tool.*]` mapping (ignoring only the `coding.shell` alias that
  // `withHostClientCodingAliases` just auto-injected). Keep exact-selector
  // deduplication when the root only overrides one or more of the four safe
  // management actions directly.
  const backgroundProcessTarget = `host/${ARCHESTRA_HOST_TARGET}/${BACKGROUND_PROCESS_TOOL_NAME}`;
  const safeBackgroundProcessSelectors = new Set(
    HOST_CLIENT_BACKGROUND_PROCESS_SAFE_ACTIONS.map(
      (action) => `${backgroundProcessTarget}(action:${action})`,
    ),
  );
  const originalDocument =
    params.originalRoot !== undefined
      ? (parsePolicyToml(params.originalRoot) ?? document)
      : document;
  const originalHostAliases = asRecord(
    asRecord(originalDocument.aliases)?.host,
  );
  const hasExplicitBackgroundProcessContract =
    rootEntries.some((entry) => {
      if (
        canonicalHostArchestraRuleTarget(entry.name) !== backgroundProcessTarget
      ) {
        return false;
      }
      const exact = canonicalHostArchestraRuleExact(entry.name);
      return exact === null || !safeBackgroundProcessSelectors.has(exact);
    }) ||
    hasBatteryRuleOrAlias({
      target: backgroundProcessTarget,
      rootDocument: originalDocument,
      hostAliases: originalHostAliases,
      batteries: params.batteries,
    });
  if (!hasExplicitBackgroundProcessContract) {
    const existingRootSelectors = new Set(
      rootEntries
        .map((entry) => canonicalHostArchestraRuleExact(entry.name))
        .filter((name): name is string => name !== null),
    );
    for (const action of HOST_CLIENT_BACKGROUND_PROCESS_SAFE_ACTIONS) {
      const selector = `${backgroundProcessTarget}(action:${action})`;
      if (!existingRootSelectors.has(selector)) {
        additions.push({ name: selector, delta: {} });
      }
    }
  }

  if (additions.length === 0) return params.root;

  const existing = Array.isArray(policy.tool) ? [...policy.tool] : [];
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
 * Renders the client subagent launch and lifecycle `[[policy.tool]]` rules for
 * `initialPolicy()`, from the same list `withHostClientToolRules` backfills
 * into saved revisions that already opt into governed subagents.
 */
export function formatHostClientSubagentToolRules(): string {
  return HOST_CLIENT_SUBAGENT_TOOL_NAMES.map(
    (tool) => `[[policy.tool]]
name = "host/${ARCHESTRA_HOST_TARGET}/${tool}"
delta = {}`,
  ).join("\n\n");
}

/**
 * Renders the session-local, tainted-resource, and background-process
 * management `[[policy.tool]]` rules for `initialPolicy()`, from the same
 * tables `withHostClientToolRules` supplies to earlier saved revisions.
 */
export function formatHostClientSessionToolRules(): string {
  const blocks: string[] = [
    ...HOST_CLIENT_SESSION_LOCAL_TOOL_NAMES.map(
      (tool) => `[[policy.tool]]
name = "host/${ARCHESTRA_HOST_TARGET}/${tool}"
delta = {}`,
    ),
    ...HOST_CLIENT_TAINTED_TOOL_RULES.map(
      ({ tool, delta }) => `[[policy.tool]]
name = "host/${ARCHESTRA_HOST_TARGET}/${tool}"
delta = ${formatInlineRecord(delta)}`,
    ),
    ...HOST_CLIENT_BACKGROUND_PROCESS_SAFE_ACTIONS.map(
      (action) => `[[policy.tool]]
name = "host/${ARCHESTRA_HOST_TARGET}/${BACKGROUND_PROCESS_TOOL_NAME}(action:${action})"
delta = {}`,
    ),
  ];
  return blocks.join("\n\n");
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
      name: "host/archestra/background_process",
      args: { command: "command" },
    },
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
    { name: "host/archestra/notebook_read", args: { file_path: "path" } },
  ],
  search_files: [{ name: "host/archestra/grep", args: { path: "path" } }],
  write_file: [
    { name: "host/archestra/write", args: { file_path: "filePath" } },
    { name: "host/archestra/create", args: { file_path: "file_path" } },
  ],
  edit_file: [
    { name: "host/archestra/edit", args: { file_path: "filePath" } },
    { name: "host/archestra/StrReplace", args: { file_path: "file_path" } },
    { name: "host/archestra/notebook_edit", args: { file_path: "path" } },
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
 * Governed subagent launch tools across supported clients. Presence of an
 * unconditional `delta = {}` rule on at least one of these alongside
 * `[policy.deployment] context_control = true` signals that a saved policy
 * already allows governed client subagents, so newer clients' subagent tools
 * can be backfilled safely.
 */
const HOST_CLIENT_SUBAGENT_LAUNCH_TOOL_NAMES = new Set<string>([
  "Agent",
  "Task",
  "Workflow",
  "AgentSwarm",
  "spawn_agent",
  "task",
  "spawn_subagent",
]);

/**
 * Client subagent launch and wait/status/control tools; each child trajectory
 * and its return cross under `policy.deployment.context_control`.
 */
const HOST_CLIENT_SUBAGENT_TOOL_NAMES = [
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
] as const;

const BACKGROUND_PROCESS_TOOL_NAME = "background_process";

/**
 * Non-executing management actions of Kilo Code's `background_process` tool
 * (the counterparts to `claude-code`'s `BashOutput` and `KillShell`). Actions
 * that execute or re-execute commands (`start`, `monitor`, `restart`) fall
 * through to the aliased `tool/coding/shell` rule.
 */
const HOST_CLIENT_BACKGROUND_PROCESS_SAFE_ACTIONS = [
  "list",
  "status",
  "logs",
  "stop",
] as const;

/**
 * Client built-ins that read untrusted external content without leaving the
 * machine (the OpenCode/Kilo Code counterpart to `claude-code`'s
 * `ReadMcpResourceTool`).
 */
const HOST_CLIENT_TAINTED_TOOL_RULES: ReadonlyArray<{
  readonly tool: string;
  readonly delta: Readonly<Record<string, unknown>>;
}> = [{ tool: "read_mcp_resource", delta: { trust: "suspicious" } }];

/**
 * Client session-local built-ins whose inputs and results stay inside the
 * session's trust boundary (the OpenCode, Kilo Code, Codex, Copilot CLI, Grok,
 * Pi and Claude Desktop Code counterparts to `claude-code`'s `TodoWrite`,
 * `Glob`, `LSP`, `Skill`, `AskUserQuestion`, `EnterPlanMode`, `ExitPlanMode`,
 * `EndConversation`, `Artifact`, `ToolSearch`, `ListMcpResourcesTool`,
 * `CronCreate`, `CronDelete`, `CronList` and `ScheduleWakeup`).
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
  "open_plan",
  "cron_create",
  "cron_delete",
  "cron_list",
  "schedule_wakeup",
  "cancel_wakeup",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "suggest",
  "chart",
  "goal",
  "goal_report",
  "agent_manager_models",
  "mcp__ccd_turn__wrap_up",
  "mcp__ccd_turn__update_plan",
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

function hasGovernedSubagentPosture(
  policy: Record<string, unknown>,
  rootEntries: ReturnType<typeof toolEntries>,
): boolean {
  if (asRecord(policy.deployment)?.context_control !== true) return false;
  return rootEntries.some((entry) => {
    if (entry.name.includes("(")) return false;
    const canonical = canonicalHostArchestraRuleTarget(entry.name);
    if (!canonical) return false;
    const toolName = canonical.slice(`host/${ARCHESTRA_HOST_TARGET}/`.length);
    if (!HOST_CLIENT_SUBAGENT_LAUNCH_TOOL_NAMES.has(toolName)) return false;
    const delta = asRecord(entry.delta);
    return (
      delta !== null &&
      Object.keys(delta).length === 0 &&
      entry.requires === undefined &&
      entry.annotator === undefined &&
      entry.forwards === undefined
    );
  });
}

function hasBatteryRuleOrAlias(params: {
  target: string;
  rootDocument: Record<string, unknown>;
  hostAliases: Record<string, unknown> | null;
  batteries: ReadonlyArray<{
    name: string;
    policy: string;
    targetPolicy?: string;
  }>;
}): boolean {
  const { target, rootDocument, hostAliases, batteries } = params;
  for (const mapped of mappedToolNames(rootDocument, hostAliases, batteries)) {
    if (canonicalHostArchestraRuleTarget(mapped) === target) return true;
  }
  for (const battery of batteries) {
    for (const policy of [battery.targetPolicy, battery.policy]) {
      if (!policy) continue;
      for (const entry of toolEntries(policy)) {
        const base = stripRuleSelector(entry.name);
        if (canonicalHostArchestraRuleTarget(base) === target) return true;
        const hostMatch = /^host\/([^/]+)\/(.+)$/.exec(base);
        if (!hostMatch) continue;
        const [, sourceHost, tool] = hostMatch;
        const targets = hostAliases?.[sourceHost];
        if (!Array.isArray(targets)) continue;
        for (const hostTarget of targets) {
          if (
            hostTarget === ARCHESTRA_HOST_TARGET &&
            `host/${ARCHESTRA_HOST_TARGET}/${tool}` === target
          ) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function ruledHostArchestraTools(params: {
  rootEntries: ReturnType<typeof toolEntries>;
  rootDocument: Record<string, unknown>;
  hostAliases: Record<string, unknown> | null;
  batteries: ReadonlyArray<{
    name: string;
    policy: string;
    targetPolicy?: string;
  }>;
}): Set<string> {
  const { rootEntries, rootDocument, hostAliases, batteries } = params;
  const ruled = new Set<string>();
  for (const entry of rootEntries) {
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
  for (const mapped of mappedToolNames(rootDocument, hostAliases, batteries)) {
    const canonical = canonicalHostArchestraRuleTarget(mapped);
    if (canonical) ruled.add(canonical);
  }
  return ruled;
}

function stripRuleSelector(name: string): string {
  const open = name.indexOf("(");
  return open === -1 ? name : name.slice(0, open);
}

function canonicalHostArchestraRuleExact(name: string): string | null {
  const open = name.indexOf("(");
  const base = canonicalHostArchestraRuleTarget(name);
  if (!base) return null;
  return open === -1 ? base : `${base}${name.slice(open)}`;
}

function formatInlineRecord(record: Readonly<Record<string, unknown>>): string {
  const entries = Object.entries(record);
  if (entries.length === 0) return "{}";
  return `{ ${entries.map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(", ")} }`;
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
