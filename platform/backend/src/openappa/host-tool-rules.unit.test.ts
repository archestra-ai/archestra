import { describe, expect, test } from "vitest";
import {
  formatHostClientCodingAliases,
  formatHostClientSessionToolRules,
  formatHostClientSubagentToolRules,
  withHostClientCodingAliases,
  withHostClientToolRules,
  withHostToolRules,
} from "./host-tool-rules";
import { asRecord, parsePolicyToml, toolEntries } from "./policy-text";

const ANNOTATED_CATCH_ALL = `[policy]
version = 2

[[policy.annotator]]
name = "tool-call"
builtin = "archestra"
ranks = ["suspicious", "trusted"]
audiences = []
marks = []
effects = []

[[policy.tool]]
name = "*"
annotator = "tool-call"
`;

const accept = async () => [];

const emptyRule = (name: string) =>
  expect.objectContaining({
    name,
    delta: {},
    annotator: undefined,
    requires: undefined,
  });

describe("withHostToolRules", () => {
  test("gives yell and the peer read empty rules ahead of an annotated catch-all", async () => {
    const text = await withHostToolRules({
      composed: ANNOTATED_CATCH_ALL,
      serverName: "archestra",
      validate: accept,
    });

    expect(toolEntries(text)).toEqual([
      emptyRule("mcp/appa/yell"),
      emptyRule("mcp/archestra/read_peer_message"),
      expect.objectContaining({ name: "*", annotator: "tool-call" }),
    ]);
  });

  test("composes the same bytes from the same document", async () => {
    const first = await withHostToolRules({
      composed: ANNOTATED_CATCH_ALL,
      serverName: "archestra",
      validate: accept,
    });
    const second = await withHostToolRules({
      composed: ANNOTATED_CATCH_ALL,
      serverName: "archestra",
      validate: accept,
    });

    expect(second).toBe(first);
    expect(
      await withHostToolRules({
        composed: first,
        serverName: "archestra",
        validate: accept,
      }),
    ).toBe(first);
  });

  test("keeps the rules the organization wrote for both tools", async () => {
    const own = `${ANNOTATED_CATCH_ALL}
[[policy.tool]]
name = "mcp/appa/yell"
annotator = "tool-call"

[[policy.tool]]
name = "mcp/archestra/read_peer_message"
annotator = "tool-call"
`;

    expect(
      await withHostToolRules({
        composed: own,
        serverName: "archestra",
        validate: accept,
      }),
    ).toBe(own);
  });

  test("keeps the composition when the runtime refuses the rules", async () => {
    const text = await withHostToolRules({
      composed: ANNOTATED_CATCH_ALL,
      serverName: "archestra",
      validate: async () => ["refused"],
    });

    expect(text).toBe(ANNOTATED_CATCH_ALL);
  });

  test("a refused peer read rule does not cost yell its rule", async () => {
    const text = await withHostToolRules({
      composed: ANNOTATED_CATCH_ALL,
      serverName: "archestra",
      validate: async (candidate) =>
        toolEntries(candidate).some(
          (tool) => tool.name === "mcp/archestra/read_peer_message",
        )
          ? ["refused"]
          : [],
    });

    expect(toolEntries(text).map((tool) => tool.name)).toEqual([
      "mcp/appa/yell",
      "*",
    ]);
  });

  test("rules the peer read under the white-labeled server name", async () => {
    const text = await withHostToolRules({
      composed: ANNOTATED_CATCH_ALL,
      serverName: "acme",
      validate: accept,
    });

    expect(toolEntries(text).map((tool) => tool.name)).toEqual([
      "mcp/appa/yell",
      "mcp/acme/read_peer_message",
      "*",
    ]);
  });
});

const ACTIVE_CODING_BATTERIES = [
  {
    name: "coding",
    policy: `[policy]
version = 2

[[policy.tool]]
name = "tool/coding/read_file"
delta = {}
`,
  },
  {
    name: "claude-code",
    policy: `[aliases.tool.coding]
read_file = [{ name = "host/claude-code/Read", args = { file_path = "file_path" } }]

[policy]
version = 2
`,
  },
];

describe("withHostClientCodingAliases", () => {
  test("fills missing client coding targets into a legacy saved root without duplicating existing entries", () => {
    const legacyRoot = `include = [
  "batteries/coding/appa.toml",
  "batteries/claude-code/appa.toml",
]

[aliases.host]
claude-code = ["archestra"]

[aliases.tool.coding]
read_file = [{ name = "host/archestra/read", args = { file_path = "filePath" } }]

[policy]
version = 2
`;

    const augmented = withHostClientCodingAliases({
      root: legacyRoot,
      batteries: ACTIVE_CODING_BATTERIES,
    });
    const codingAliases = asRecord(
      asRecord(asRecord(parsePolicyToml(augmented)?.aliases)?.tool)?.coding,
    );

    expect(codingAliases?.read_file).toEqual([
      { name: "host/archestra/read", args: { file_path: "filePath" } },
      { name: "host/archestra/read_file", args: { file_path: "target_file" } },
      { name: "host/archestra/view", args: { file_path: "file_path" } },
      { name: "host/archestra/notebook_read", args: { file_path: "path" } },
    ]);
    expect(codingAliases?.write_file).toEqual([
      { name: "host/archestra/write", args: { file_path: "filePath" } },
      { name: "host/archestra/create", args: { file_path: "file_path" } },
    ]);
    expect(codingAliases?.edit_file).toEqual([
      { name: "host/archestra/edit", args: { file_path: "filePath" } },
      { name: "host/archestra/StrReplace", args: { file_path: "file_path" } },
      { name: "host/archestra/notebook_edit", args: { file_path: "path" } },
    ]);
    // Cursor's capitalised Shell and Kilo Code's background_process are mapped alongside bash/shell.
    expect(codingAliases?.shell).toContainEqual({
      name: "host/archestra/Shell",
      args: { command: "command" },
    });
    expect(codingAliases?.shell).toContainEqual({
      name: "host/archestra/background_process",
      args: { command: "command" },
    });
    expect(codingAliases?.fetch_url).toEqual([
      { name: "host/archestra/webfetch", args: { url: "url" } },
      {
        name: "host/archestra/mcp__workspace__web_fetch",
        args: { url: "url" },
      },
      { name: "host/archestra/FetchURL", args: { url: "url" } },
      { name: "host/archestra/web_fetch", args: { url: "url" } },
    ]);
    expect(codingAliases?.web_search).toEqual([
      { name: "host/archestra/websearch" },
      { name: "host/archestra/web_search" },
      { name: "host/archestra/SearchWeb" },
    ]);
    expect(
      withHostClientCodingAliases({
        root: augmented,
        batteries: ACTIVE_CODING_BATTERIES,
      }),
    ).toBe(augmented);
  });

  test("returns a current initial policy root byte-for-byte unchanged", () => {
    const currentRoot = `include = [
  "batteries/coding/appa.toml",
  "batteries/claude-code/appa.toml",
]

[aliases.host]
claude-code = ["archestra"]

# Operator comment stays untouched when all targets are present.
${formatHostClientCodingAliases()}

[policy]
version = 2
`;

    expect(
      withHostClientCodingAliases({
        root: currentRoot,
        batteries: ACTIVE_CODING_BATTERIES,
      }),
    ).toBe(currentRoot);
  });

  test("leaves the root untouched when coding is absent, stubbed, or claude-code does not bind archestra", () => {
    const rootWithoutAliases = `[aliases.host]
claude-code = ["archestra"]

[policy]
version = 2
`;
    expect(
      withHostClientCodingAliases({
        root: rootWithoutAliases,
        batteries: [],
      }),
    ).toBe(rootWithoutAliases);
    expect(
      withHostClientCodingAliases({
        root: rootWithoutAliases,
        batteries: [{ name: "coding", policy: "[policy]\nversion = 2\n" }],
      }),
    ).toBe(rootWithoutAliases);

    const otherHostRoot = `[aliases.host]
claude-code = ["custom-host"]

[policy]
version = 2
`;
    expect(
      withHostClientCodingAliases({
        root: otherHostRoot,
        batteries: ACTIVE_CODING_BATTERIES,
      }),
    ).toBe(otherHostRoot);
  });

  test("preserves custom operator mappings for a client tool name without adding a duplicate", () => {
    const customRoot = `[aliases.host]
claude-code = ["archestra"]

[aliases.tool.custom]
reader = [{ name = "host/archestra/view", args = { target = "path" } }]

[aliases.tool.coding]
read_file = [{ name = "host/archestra/read_file", args = { file_path = "custom_arg" } }]

[policy]
version = 2
`;
    const augmented = withHostClientCodingAliases({
      root: customRoot,
      batteries: ACTIVE_CODING_BATTERIES,
    });
    const codingAliases = asRecord(
      asRecord(asRecord(parsePolicyToml(augmented)?.aliases)?.tool)?.coding,
    );

    expect(codingAliases?.read_file).toEqual([
      { name: "host/archestra/read_file", args: { file_path: "custom_arg" } },
      { name: "host/archestra/read", args: { file_path: "filePath" } },
      { name: "host/archestra/notebook_read", args: { file_path: "path" } },
    ]);
  });

  test("scans active targetPolicy aliases so multi-user target mappings are not duplicated", () => {
    const rootWithoutCodingAliases = `[aliases.host]
claude-code = ["archestra"]

[policy]
version = 2
`;
    const batteriesWithTargetAliases = [
      {
        name: "coding",
        policy: "[policy]\nversion = 2\n",
        targetPolicy: `[policy]
version = 2

[[policy.tool]]
name = "tool/coding/read_file"
delta = {}
`,
      },
      {
        name: "claude-code",
        policy: `[aliases.tool.coding]
read_file = [{ name = "host/claude-code/Read", args = { file_path = "file_path" } }]

[policy]
version = 2
`,
        targetPolicy: `[aliases.tool.coding]
read_file = [{ name = "host/claude-code/view", args = { file_path = "file_path" } }]

[policy]
version = 2
`,
      },
    ];

    const augmented = withHostClientCodingAliases({
      root: rootWithoutCodingAliases,
      batteries: batteriesWithTargetAliases,
    });
    const codingAliases = asRecord(
      asRecord(asRecord(parsePolicyToml(augmented)?.aliases)?.tool)?.coding,
    );

    expect(codingAliases?.read_file).toEqual([
      { name: "host/archestra/read", args: { file_path: "filePath" } },
      { name: "host/archestra/read_file", args: { file_path: "target_file" } },
      { name: "host/archestra/notebook_read", args: { file_path: "path" } },
    ]);
    expect(codingAliases?.write_file).toEqual([
      { name: "host/archestra/write", args: { file_path: "filePath" } },
      { name: "host/archestra/create", args: { file_path: "file_path" } },
    ]);
  });
});

const ACTIVE_CLAUDE_CODE_BATTERIES = [
  {
    name: "claude-code",
    policy: `[policy]
version = 2

[[policy.tool]]
name = "host/claude-code/TodoWrite"
delta = {}
`,
  },
];

describe("withHostClientToolRules", () => {
  test("fills missing session-local built-in rules ahead of the catch-all without rewriting existing operator rules or restoring removed non-session rules", () => {
    const legacyRoot = `include = ["batteries/claude-code/appa.toml"]

[aliases.host]
claude-code = ["archestra"]

[policy]
version = 2

[[policy.tool]]
name = "host/archestra/todowrite(todos:*secret*)"
delta = { audience = ["self"] }

[[policy.tool]]
name = "builtin:glob"
requires = { attention = ["human-approval"] }
delta = {}

[[policy.tool]]
name = "question"
requires = { attention = ["blocked"] }
delta = {}

[[policy.tool]]
name = "host/archestra/skill"
annotator = "archestra.llm-annotator"

[[policy.tool]]
name = "*"
annotator = "archestra.llm-annotator"
`;

    const augmented = withHostClientToolRules({
      root: legacyRoot,
      batteries: ACTIVE_CLAUDE_CODE_BATTERIES,
    });
    const entries = toolEntries(augmented);
    const names = entries.map((entry) => entry.name);

    // Operator rules (including selector-only, builtin:, bare spellings, and annotator opt-outs) stand untouched.
    expect(names.filter((name) => name.includes("todowrite"))).toEqual([
      "host/archestra/todowrite(todos:*secret*)",
    ]);
    expect(names.filter((name) => name.endsWith("glob"))).toEqual([
      "builtin:glob",
    ]);
    expect(names.filter((name) => name.endsWith("question"))).toEqual([
      "question",
      "host/archestra/ask_user_question",
    ]);
    expect(entries.filter((entry) => entry.name.endsWith("skill"))).toEqual([
      expect.objectContaining({
        name: "host/archestra/skill",
        annotator: "archestra.llm-annotator",
      }),
    ]);
    // Subagent launch rules that an operator omitted or deleted are not re-added here.
    expect(names).not.toContain("host/archestra/spawn_agent");
    expect(names).not.toContain("host/archestra/task");

    // Missing session-local tools are inserted before `*`.
    const catchAllIndex = names.indexOf("*");
    expect(catchAllIndex).toBe(names.length - 1);
    for (const expected of [
      "host/archestra/todoread",
      "host/archestra/update_plan",
      "host/archestra/lsp",
      "host/archestra/request_user_input",
      "host/archestra/ask_user",
      "host/archestra/ask_user_question",
      "host/archestra/pi_ask_user",
      "host/archestra/plan_enter",
      "host/archestra/plan_exit",
      "host/archestra/open_plan",
      "host/archestra/cron_create",
      "host/archestra/cron_delete",
      "host/archestra/cron_list",
      "host/archestra/schedule_wakeup",
      "host/archestra/cancel_wakeup",
      "host/archestra/list_mcp_resources",
      "host/archestra/list_mcp_resource_templates",
      "host/archestra/suggest",
      "host/archestra/chart",
      "host/archestra/goal",
      "host/archestra/goal_report",
      "host/archestra/agent_manager_models",
      "host/archestra/mcp__ccd_turn__wrap_up",
      "host/archestra/mcp__ccd_turn__update_plan",
      "host/archestra/background_process(action:list)",
      "host/archestra/background_process(action:status)",
      "host/archestra/background_process(action:logs)",
      "host/archestra/background_process(action:stop)",
    ]) {
      const idx = names.indexOf(expected);
      expect(idx, expected).toBeGreaterThan(0);
      expect(idx, expected).toBeLessThan(catchAllIndex);
      expect(entries[idx]).toMatchObject({ name: expected, delta: {} });
    }
    expect(names).not.toContain(
      "host/archestra/background_process(action:restart)",
    );
    expect(
      entries.find(
        (entry) => entry.name === "host/archestra/read_mcp_resource",
      ),
    ).toMatchObject({
      name: "host/archestra/read_mcp_resource",
      delta: { trust: "suspicious" },
    });
    // Tools that execute code, read other sessions, or communicate across tasks stay governed.
    for (const annotated of [
      "host/archestra/notebook_execute",
      "host/archestra/agent_manager",
      "host/archestra/board_post",
      "host/archestra/board_read",
      "host/archestra/kilo_local_recall",
    ]) {
      expect(names).not.toContain(annotated);
    }

    expect(
      withHostClientToolRules({
        root: augmented,
        batteries: ACTIVE_CLAUDE_CODE_BATTERIES,
      }),
    ).toBe(augmented);
  });

  test("backfills missing subagent rules only when context_control is on and an unconditional launch rule exists", () => {
    const withSubagentPosture = `include = ["batteries/claude-code/appa.toml"]

[aliases.host]
claude-code = ["archestra"]

[policy]
version = 2

[policy.deployment]
context_control = true

[[policy.tool]]
name = "host/archestra/Agent"
delta = {}

[[policy.tool]]
name = "host/archestra/spawn_subagent"
annotator = "archestra.llm-annotator"

[[policy.tool]]
name = "*"
annotator = "archestra.llm-annotator"
`;

    const augmented = withHostClientToolRules({
      root: withSubagentPosture,
      batteries: ACTIVE_CLAUDE_CODE_BATTERIES,
    });
    const entries = toolEntries(augmented);
    const names = entries.map((entry) => entry.name);
    for (const expected of [
      "host/archestra/Task",
      "host/archestra/Workflow",
      "host/archestra/AgentSwarm",
      "host/archestra/spawn_agent",
      "host/archestra/wait_agent",
      "host/archestra/list_agents",
      "host/archestra/close_agent",
      "host/archestra/interrupt_agent",
      "host/archestra/task",
      "host/archestra/read_agent",
    ]) {
      expect(names).toContain(expected);
      expect(entries.find((entry) => entry.name === expected)).toMatchObject({
        name: expected,
        delta: {},
      });
    }
    // Operator override for spawn_subagent stands untouched.
    expect(
      entries.filter((entry) => entry.name === "host/archestra/spawn_subagent"),
    ).toEqual([
      expect.objectContaining({
        name: "host/archestra/spawn_subagent",
        annotator: "archestra.llm-annotator",
      }),
    ]);

    // Without context_control = true, subagent tools are not backfilled.
    const withoutContextControl = withSubagentPosture.replace(
      "context_control = true",
      "context_control = false",
    );
    expect(
      toolEntries(
        withHostClientToolRules({
          root: withoutContextControl,
          batteries: ACTIVE_CLAUDE_CODE_BATTERIES,
        }),
      ).map((entry) => entry.name),
    ).not.toContain("host/archestra/task");

    // When all launch rules were annotated (no unconditional empty-delta launch rule), nothing is backfilled.
    const annotatedLaunchOnly = withSubagentPosture.replace(
      'name = "host/archestra/Agent"\ndelta = {}',
      'name = "host/archestra/Agent"\nannotator = "archestra.llm-annotator"',
    );
    expect(
      toolEntries(
        withHostClientToolRules({
          root: annotatedLaunchOnly,
          batteries: ACTIVE_CLAUDE_CODE_BATTERIES,
        }),
      ).map((entry) => entry.name),
    ).not.toContain("host/archestra/task");
  });

  test("keeps background_process management selectors alongside coding shell alias and honors explicit root overrides", () => {
    const legacyRoot = `include = ["batteries/coding/appa.toml", "batteries/claude-code/appa.toml"]

[aliases.host]
claude-code = ["archestra"]

[policy]
version = 2

[[policy.tool]]
name = "host/archestra/background_process(action:logs)"
annotator = "archestra.llm-annotator"

[[policy.tool]]
name = "*"
annotator = "archestra.llm-annotator"
`;
    const batteries = [
      ...ACTIVE_CODING_BATTERIES,
      ...ACTIVE_CLAUDE_CODE_BATTERIES.filter((b) => b.name !== "claude-code"),
    ];
    const withAliases = withHostClientCodingAliases({
      root: legacyRoot,
      batteries,
    });
    const augmented = withHostClientToolRules({
      root: withAliases,
      batteries: ACTIVE_CLAUDE_CODE_BATTERIES,
      originalRoot: legacyRoot,
    });
    const entries = toolEntries(augmented);
    expect(
      entries.find(
        (e) => e.name === "host/archestra/background_process(action:list)",
      ),
    ).toMatchObject({ delta: {} });
    expect(
      entries.filter(
        (e) => e.name === "host/archestra/background_process(action:logs)",
      ),
    ).toEqual([
      expect.objectContaining({
        name: "host/archestra/background_process(action:logs)",
        annotator: "archestra.llm-annotator",
      }),
    ]);

    // An explicit bare root rule for background_process prevents injecting any action selectors.
    const bareOverrideRoot = `include = ["batteries/claude-code/appa.toml"]

[aliases.host]
claude-code = ["archestra"]

[policy]
version = 2

[[policy.tool]]
name = "host/archestra/background_process"
annotator = "archestra.llm-annotator"
`;
    const bareNames = toolEntries(
      withHostClientToolRules({
        root: bareOverrideRoot,
        batteries: ACTIVE_CLAUDE_CODE_BATTERIES,
      }),
    ).map((entry) => entry.name);
    expect(bareNames).not.toContain(
      "host/archestra/background_process(action:list)",
    );

    // An explicit operator alias (e.g. private battery contract) or battery-owned
    // rule for background_process must not be shadowed by injected management rules.
    const explicitAliasRoot = `include = ["batteries/coding/appa.toml", "batteries/claude-code/appa.toml", "batteries/private/appa.toml"]

[aliases.host]
claude-code = ["archestra"]

[aliases.tool.private]
background = [{ name = "host/archestra/background_process" }]

[policy]
version = 2

[[policy.tool]]
name = "*"
annotator = "archestra.llm-annotator"
`;
    const explicitAliased = withHostClientToolRules({
      root: withHostClientCodingAliases({
        root: explicitAliasRoot,
        batteries: ACTIVE_CODING_BATTERIES,
      }),
      batteries: ACTIVE_CLAUDE_CODE_BATTERIES,
      originalRoot: explicitAliasRoot,
    });
    const explicitAliasNames = toolEntries(explicitAliased).map(
      (entry) => entry.name,
    );
    for (const action of ["list", "status", "logs", "stop"]) {
      expect(explicitAliasNames).not.toContain(
        `host/archestra/background_process(action:${action})`,
      );
    }

    // A battery-declared rule for host/claude-code/background_process also stands untouched.
    const batteriesWithBackgroundRule = [
      {
        name: "claude-code",
        policy: `[policy]
version = 2

[[policy.tool]]
name = "host/claude-code/background_process"
requires = { trust = "trusted" }
delta = { audience = ["self"] }
`,
      },
    ];
    const batteryRuledNames = toolEntries(
      withHostClientToolRules({
        root: legacyRoot,
        batteries: batteriesWithBackgroundRule,
        originalRoot: legacyRoot,
      }),
    ).map((entry) => entry.name);
    expect(batteryRuledNames).not.toContain(
      "host/archestra/background_process(action:list)",
    );

    // Non-exact selector rules (wildcards or custom argument selectors) also
    // constitute an existing contract and must not be shadowed by empty-delta
    // management selectors.
    for (const selector of [
      "host/archestra/background_process(action:*)",
      "host/archestra/background_process(action:log*)",
      "host/archestra/background_process(workdir:/prod/*)",
    ]) {
      const selectorOnlyRoot = `include = ["batteries/claude-code/appa.toml"]

[aliases.host]
claude-code = ["archestra"]

[policy]
version = 2

[[policy.tool]]
name = ${JSON.stringify(selector)}
requires = { trust = "trusted" }
delta = { audience = ["self"] }

[[policy.tool]]
name = "*"
annotator = "archestra.llm-annotator"
`;
      const selectorNames = toolEntries(
        withHostClientToolRules({
          root: selectorOnlyRoot,
          batteries: ACTIVE_CLAUDE_CODE_BATTERIES,
          originalRoot: selectorOnlyRoot,
        }),
      ).map((entry) => entry.name);
      expect(selectorNames, selector).toContain(selector);
      for (const action of ["list", "status", "logs", "stop"]) {
        expect(selectorNames, `${selector} -> ${action}`).not.toContain(
          `host/archestra/background_process(action:${action})`,
        );
      }
    }
  });

  test("covers every supported client spawn, question, and safe Kilo Code built-in in formatted initial rules", () => {
    const formatted = `${formatHostClientCodingAliases()}\n\n[policy]\nversion = 2\n\n${formatHostClientSubagentToolRules()}\n\n${formatHostClientSessionToolRules()}\n`;
    const entries = toolEntries(formatted);
    const ruledNames = new Set(entries.map((entry) => entry.name));
    const codingAliases = asRecord(
      asRecord(asRecord(parsePolicyToml(formatted)?.aliases)?.tool)?.coding,
    );
    const aliasedNames = new Set<string>();
    for (const targets of Object.values(codingAliases ?? {})) {
      if (!Array.isArray(targets)) continue;
      for (const target of targets) {
        const name = asRecord(target)?.name;
        if (typeof name === "string") aliasedNames.add(name);
      }
    }

    for (const spawnOrQuestion of [
      "Agent",
      "Task",
      "Workflow",
      "AgentSwarm",
      "spawn_agent",
      "task",
      "read_agent",
      "spawn_subagent",
      "question",
      "request_user_input",
      "ask_user",
      "ask_user_question",
      "pi_ask_user",
    ]) {
      expect(ruledNames, spawnOrQuestion).toContain(
        `host/archestra/${spawnOrQuestion}`,
      );
    }

    for (const aliased of [
      "bash",
      "background_process",
      "read",
      "notebook_read",
      "write",
      "edit",
      "notebook_edit",
      "grep",
      "webfetch",
      "websearch",
    ]) {
      expect(aliasedNames, aliased).toContain(`host/archestra/${aliased}`);
    }
  });

  test("returns a current root containing all host client rules byte-for-byte unchanged", () => {
    const current = `include = ["batteries/claude-code/appa.toml"]

[aliases.host]
claude-code = ["archestra"]

[policy]
version = 2

# Operator comment stays untouched when all targets are present.
${formatHostClientSessionToolRules()}

[[policy.tool]]
name = "*"
annotator = "tool-call"
`;
    expect(
      withHostClientToolRules({
        root: current,
        batteries: ACTIVE_CLAUDE_CODE_BATTERIES,
      }),
    ).toBe(current);
  });

  test("leaves the root untouched when claude-code is absent, stubbed, or bound to another host", () => {
    const root = `[aliases.host]
claude-code = ["archestra"]

[policy]
version = 2

[[policy.tool]]
name = "*"
annotator = "tool-call"
`;
    expect(withHostClientToolRules({ root, batteries: [] })).toBe(root);
    expect(
      withHostClientToolRules({
        root,
        batteries: [{ name: "claude-code", policy: "[policy]\nversion = 2\n" }],
      }),
    ).toBe(root);
    const otherHost = root.replace('"archestra"', '"custom"');
    expect(
      withHostClientToolRules({
        root: otherHost,
        batteries: ACTIVE_CLAUDE_CODE_BATTERIES,
      }),
    ).toBe(otherHost);
  });

  test("appends missing session-local rules at the end when the policy declares no catch-all rule", () => {
    const withoutCatchAll = `include = ["batteries/claude-code/appa.toml"]

[aliases.host]
claude-code = ["archestra"]

[policy]
version = 2

[[policy.tool]]
name = "host/archestra/custom_first"
delta = {}
`;
    const augmented = withHostClientToolRules({
      root: withoutCatchAll,
      batteries: ACTIVE_CLAUDE_CODE_BATTERIES,
    });
    const names = toolEntries(augmented).map((entry) => entry.name);
    expect(names[0]).toBe("host/archestra/custom_first");
    expect(names).toContain("host/archestra/todowrite");
    expect(names).not.toContain("*");
  });

  test("does not inject an empty-delta default for a session-local tool already mapped through root or battery [aliases.tool.*]", () => {
    const aliasedRoot = `include = ["batteries/coding/appa.toml", "batteries/claude-code/appa.toml"]

[aliases.host]
claude-code = ["archestra"]

[aliases.tool.coding]
read_file = [
  { name = "host/archestra/read", args = { file_path = "filePath" } },
  { name = "host/archestra/lsp", args = { file_path = "filePath" } },
]
search_files = [{ name = "builtin:glob", args = { path = "path" } }]

[policy]
version = 2

[[policy.tool]]
name = "*"
annotator = "archestra.llm-annotator"
`;
    const batteriesWithAlias = [
      {
        name: "coding",
        policy: `[policy]
version = 2

[[policy.tool]]
name = "tool/coding/read_file"
delta = {}
`,
      },
      {
        name: "claude-code",
        policy: `[aliases.tool.coding]
read_file = [{ name = "host/claude-code/cancel_wakeup" }]

[policy]
version = 2

[[policy.tool]]
name = "host/claude-code/TodoWrite"
delta = {}
`,
      },
    ];

    const augmented = withHostClientToolRules({
      root: aliasedRoot,
      batteries: batteriesWithAlias,
    });
    const names = toolEntries(augmented).map((entry) => entry.name);

    expect(names).not.toContain("host/archestra/lsp");
    expect(names).not.toContain("host/archestra/glob");
    expect(names).not.toContain("host/archestra/cancel_wakeup");
    expect(names).toContain("host/archestra/todowrite");
  });
});
