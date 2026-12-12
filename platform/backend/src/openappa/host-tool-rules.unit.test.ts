import { describe, expect, test } from "vitest";
import {
  formatHostClientCodingAliases,
  formatHostClientSessionToolRules,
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
    ]);
    expect(codingAliases?.write_file).toEqual([
      { name: "host/archestra/write", args: { file_path: "filePath" } },
    ]);
    expect(codingAliases?.edit_file).toEqual([
      { name: "host/archestra/edit", args: { file_path: "filePath" } },
      { name: "host/archestra/StrReplace", args: { file_path: "file_path" } },
    ]);
    // Cursor's capitalised Shell is its own target beside Codex's `shell`.
    expect(codingAliases?.shell).toContainEqual({
      name: "host/archestra/Shell",
      args: { command: "command" },
    });
    expect(codingAliases?.fetch_url).toEqual([
      { name: "host/archestra/webfetch", args: { url: "url" } },
    ]);
    expect(codingAliases?.web_search).toEqual([
      { name: "host/archestra/websearch" },
      { name: "host/archestra/web_search" },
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
read_file = [{ name = "host/claude-code/read", args = { file_path = "filePath" } }]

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

    expect(codingAliases?.read_file).toBeUndefined();
    expect(codingAliases?.write_file).toEqual([
      { name: "host/archestra/write", args: { file_path: "filePath" } },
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

    // Selector rules stand first while still receiving a plain empty-delta fallback ahead of `*`;
    // unsuffixed operator rules (builtin:, bare spellings, and annotator opt-outs) suppress the default.
    expect(names.filter((name) => name.includes("todowrite"))).toEqual([
      "host/archestra/todowrite(todos:*secret*)",
      "host/archestra/todowrite",
    ]);
    expect(names.filter((name) => name.endsWith("glob"))).toEqual([
      "builtin:glob",
    ]);
    expect(names.filter((name) => name.endsWith("question"))).toEqual([
      "question",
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
      "host/archestra/plan_enter",
      "host/archestra/plan_exit",
      "host/archestra/cron_create",
      "host/archestra/cron_delete",
      "host/archestra/cron_list",
      "host/archestra/schedule_wakeup",
      "host/archestra/cancel_wakeup",
    ]) {
      const idx = names.indexOf(expected);
      expect(idx, expected).toBeGreaterThan(0);
      expect(idx, expected).toBeLessThan(catchAllIndex);
      expect(entries[idx]).toMatchObject({ name: expected, delta: {} });
    }

    expect(
      withHostClientToolRules({
        root: augmented,
        batteries: ACTIVE_CLAUDE_CODE_BATTERIES,
      }),
    ).toBe(augmented);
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

  test("does not treat a server-scoped MCP rule as covering a same-named host session-local built-in", () => {
    const serverScopedRoot = `include = ["batteries/claude-code/appa.toml"]

[aliases.host]
claude-code = ["archestra"]

[policy]
version = 2

[[policy.tool]]
name = "todowrite"
server = "payments_api"
delta = { audience = ["self"] }

[[policy.tool]]
name = "*"
annotator = "archestra.llm-annotator"
`;

    const augmented = withHostClientToolRules({
      root: serverScopedRoot,
      batteries: ACTIVE_CLAUDE_CODE_BATTERIES,
    });
    const entries = toolEntries(augmented);
    const todowriteEntries = entries.filter(
      (entry) =>
        entry.name === "todowrite" || entry.name === "host/archestra/todowrite",
    );

    expect(todowriteEntries).toEqual([
      expect.objectContaining({
        name: "todowrite",
        server: "payments_api",
        delta: { audience: ["self"] },
      }),
      expect.objectContaining({
        name: "host/archestra/todowrite",
        delta: {},
      }),
    ]);
  });
});
