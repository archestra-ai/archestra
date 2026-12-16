import { describe, expect, test } from "vitest";
import { callOutcome } from "@/test/openappa-rulings";
import { environmentView, lowerEnvironmentLevels } from "./environment-levels";
import {
  type MoveEnvironment,
  plannedRootRulesMove,
  type RootRulesMove,
} from "./root-rules-move";

/**
 * The policy, which is the built-in environment's: rules for payments_api,
 * which Launch and Explore both hold, and for ledger, which the built-in
 * environment holds.
 */
const ROOT = `include = ["batteries/github/appa.toml"]

[aliases.mcp]
github = ["github_work"]

[policy]
version = 2

[[policy.annotator]]
name = "refund-check"
builtin = "archestra"

# Invoices are read by anyone.
[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}

# Refunds are checked first.
[[policy.tool]]
name = "payments_api__refund_payment"
annotator = "refund-check"

[[policy.tool]]
name = "ledger__export"
requires = { trust = "trusted" }

[[policy.tool]]
name = "*"
annotator = "refund-check"

[policy.deployment]
confined_results = ["payments_api__get_invoice", "ledger__export"]
`;

const LAUNCH = "launch";
const EXPLORE = "explore";

const environments = (
  levels: Partial<Record<string, string>> = {},
): MoveEnvironment[] => [
  {
    key: EXPLORE,
    level: levels[EXPLORE] ?? "",
    servers: ["payments_api", "github_work"],
  },
  {
    key: LAUNCH,
    level: levels[LAUNCH] ?? "",
    servers: ["payments_api", "github_work"],
  },
];

/** The built-in environment's servers: the root is its policy. */
const DEFAULT_SERVERS = ["ledger"];

const everyServer = (list: readonly MoveEnvironment[]) =>
  list.flatMap((environment) =>
    environment.servers.map((prefix) => ({ key: environment.key, prefix })),
  );

/** The calls the invariant checks, by server. */
const TOOLS = {
  payments_api: ["get_invoice", "refund_payment", "void_payment"],
  github_work: ["create_issue", "read_file", "merge"],
  ledger: ["export", "import"],
};

describe("moving the root's server rules into the environments", () => {
  test("every server's rules go to its environment, with their comments and confined results, and leave the root, which keeps its aliases, include, annotators, wildcard and the built-in environment's rules", () => {
    const list = environments();
    const move = planned({ root: ROOT, environments: list, everything: true });

    expect(move.levels.get(LAUNCH)).toBe(`# Invoices are read by anyone.
[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}

# Refunds are checked first.
[[policy.tool]]
name = "payments_api__refund_payment"
annotator = "refund-check"

[policy.deployment]
confined_results = ["payments_api__get_invoice"]
`);
    expect(move.levels.get(EXPLORE)).toBe(move.levels.get(LAUNCH));
    expect([...move.levels.keys()].sort()).toEqual([EXPLORE, LAUNCH]);
    expect(move.root).toBe(`include = ["batteries/github/appa.toml"]

[aliases.mcp]
github = ["github_work"]

[policy]
version = 2

[[policy.annotator]]
name = "refund-check"
builtin = "archestra"

[[policy.tool]]
name = "ledger__export"
requires = { trust = "trusted" }

[[policy.tool]]
name = "*"
annotator = "refund-check"

[policy.deployment]
confined_results = ["ledger__export"]
`);
    expect(
      move.rules.map(({ name, copiedTo, kept }) => [name, copiedTo, kept]),
    ).toEqual([
      ["payments_api__get_invoice", [EXPLORE, LAUNCH], []],
      ["payments_api__refund_payment", [EXPLORE, LAUNCH], []],
    ]);
    expectSameRulings({ root: ROOT, environments: list, move });
  });

  test("a rule the environment holds under the same key already is not copied, and the root's leaves once every environment holds one", () => {
    const own = `# In Launch, nobody refunds.
[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["blocked"] }
`;
    const list = environments({ [LAUNCH]: own });
    const move = planned({ root: ROOT, environments: list });

    expect(move.levels.get(LAUNCH)).toBe(`${own}
# Invoices are read by anyone.
[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}

[policy.deployment]
confined_results = ["payments_api__get_invoice"]
`);
    expect(ruleOf(move, "payments_api__refund_payment")).toMatchObject({
      copiedTo: [EXPLORE],
      kept: [],
    });
    expect(move.root).not.toContain("payments_api__refund_payment");
    expectSameRulings({ root: ROOT, environments: list, move });
  });

  test("a move brings a server's rules into an environment whether it writes the copy or finds it there, as a move that stopped after its copies left them", () => {
    const list = environments();
    const first = planned({ root: ROOT, environments: list, everything: true });
    const pairs = (move: RootRulesMove) =>
      move.carried.map(({ key, prefix }) => `${key}:${prefix}`).sort();
    expect(pairs(first)).toEqual([
      "explore:payments_api",
      "launch:payments_api",
    ]);
    // The copies were saved, and the root was not: the next move writes no
    // copy, takes the rules out of the root, and brings the same servers.
    const stopped = environments(Object.fromEntries(first.levels));
    const second = planned({
      root: ROOT,
      environments: stopped,
      everything: true,
    });
    expect(second.levels.size).toBe(0);
    expect(second.root).toBe(first.root);
    expect(pairs(second)).toEqual(pairs(first));
    // A rule that stays in the root brings nothing: Explore still follows it.
    const partial = planned({
      root: ROOT,
      environments: environments({ [LAUNCH]: first.levels.get(LAUNCH) }),
      scope: [{ key: LAUNCH, prefix: "payments_api" }],
    });
    expect(partial.levels.size).toBe(0);
    expect(pairs(partial)).toEqual([]);
  });

  test("a rule under a name an [aliases.mcp] line binds goes under that name, to the servers it reaches in each environment, the environment's own line first", () => {
    const root = `[aliases.mcp]
github = ["github_work"]

[policy]
version = 2

[[policy.tool]]
name = "github__create_issue"
requires = { trust = "trusted" }
`;
    // In Explore, github stands for payments_api instead.
    const explore = `[aliases.mcp]
github = ["payments_api"]
`;
    const list = environments({ [EXPLORE]: explore });
    const move = planned({
      root,
      environments: list,
      scope: [{ key: LAUNCH, prefix: "github_work" }],
    });

    expect(move.levels.get(LAUNCH)).toBe(`[[policy.tool]]
name = "github__create_issue"
requires = { trust = "trusted" }
`);
    expect(move.levels.has(EXPLORE)).toBe(false);
    // Explore's payments_api still follows the root's rule under github.
    expect(ruleOf(move, "github__create_issue")).toMatchObject({
      copiedTo: [LAUNCH],
      kept: [{ kind: "followed", environments: [EXPLORE] }],
    });
    expect(move.root).toBe(root);
    expectSameRulings({ root, environments: list, move });
  });

  test("a rule written after one that stays and could rule the same calls stays, with every later rule for that tool under its name; the server's other rules go", () => {
    const root = `[aliases.mcp]
github = ["github_work"]

[policy]
version = 2

[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}

# Any server's read_file reads private files.
[[policy.tool]]
name = "read_file"
delta = { audience = ["internal"] }

[[policy.tool]]
name = "github__read_file(path:/docs/*)"
delta = {}

[[policy.tool]]
name = "github__read_file"
delta = { audience = ["internal"] }

[[policy.tool]]
name = "github__create_issue"
requires = { trust = "trusted" }

[[policy.tool]]
name = "ledger__export"
delta = {}
`;
    const list = environments();
    const move = planned({ root, environments: list });

    for (const rule of ["github__read_file(path:/docs/*)", "github__read_file"])
      expect(ruleOf(move, rule)).toEqual(
        expect.objectContaining({
          copiedTo: [],
          kept: [EXPLORE, LAUNCH].map((environment) => ({
            kind: "order",
            environment,
            server: "github_work",
            after: "read_file",
          })),
        }),
      );
    for (const rule of ["payments_api__get_invoice", "github__create_issue"])
      expect(ruleOf(move, rule).kept).toEqual([]);
    // ledger is the built-in environment's: its rule is not the move's.
    expect(move.rules.map(({ name }) => name)).not.toContain("ledger__export");
    expect(move.root).toContain('name = "ledger__export"');
    expect(move.root).toContain('name = "github__read_file"');
    expect(move.root).not.toContain("github__create_issue");
    expectSameRulings({ root, environments: list, move });
  });

  test("a rule under another name that stays holds back the later rules for the same tool of the server it reaches", () => {
    const root = `[aliases.mcp]
"pay.v1" = ["payments_api"]

[policy]
version = 2

[[policy.tool]]
name = "pay.v1__refund_payment"
requires = { attention = ["human-approval"] }

[[policy.tool]]
name = "payments_api__refund_payment"
delta = {}

[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}
`;
    const list = environments();
    const move = planned({
      root,
      environments: list,
      scope: [{ key: LAUNCH, prefix: "payments_api" }],
    });

    expect(ruleOf(move, "pay.v1__refund_payment").kept[0]).toMatchObject({
      kind: "refused",
      environment: LAUNCH,
    });
    expect(ruleOf(move, "payments_api__refund_payment").kept).toEqual([
      {
        kind: "order",
        environment: LAUNCH,
        server: "payments_api",
        after: "pay.v1__refund_payment",
      },
      { kind: "followed", environments: [EXPLORE] },
    ]);
    expect(ruleOf(move, "payments_api__get_invoice").copiedTo).toEqual([
      LAUNCH,
    ]);
    expect(move.levels.get(LAUNCH)).toBe(`[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}
`);
    expectSameRulings({ root, environments: list, move });
  });

  test("a move of one server or one environment copies its rules and leaves them in the root for the environments that still follow them", () => {
    const list = environments();
    for (const scope of [
      [{ key: LAUNCH, prefix: "payments_api" }],
      everyServer(list).filter(({ key }) => key === LAUNCH),
    ]) {
      const move = planned({ root: ROOT, environments: list, scope });
      expect([...move.levels.keys()]).toEqual([LAUNCH]);
      expect(ruleOf(move, "payments_api__get_invoice")).toMatchObject({
        copiedTo: [LAUNCH],
        kept: [{ kind: "followed", environments: [EXPLORE] }],
      });
      expect(move.root).toBe(ROOT);
      // ledger is the built-in environment's: nothing is said about it.
      expect(move.rules.map(({ name }) => name)).not.toContain(
        "ledger__export",
      );
      expectSameRulings({ root: ROOT, environments: list, move });
    }
  });

  test("a move into one environment leaves the root's rule for another environment that has its own rule for the same calls", () => {
    const own = `# In Launch, refunds wait for a person.
[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["human-approval"] }
`;
    const list = environments({ [LAUNCH]: own });
    const move = planned({
      root: ROOT,
      environments: list,
      scope: [{ key: EXPLORE, prefix: "payments_api" }],
    });

    expect([...move.levels.keys()]).toEqual([EXPLORE]);
    // Launch reads its own refund rule first, and was not asked about.
    expect(ruleOf(move, "payments_api__refund_payment")).toMatchObject({
      copiedTo: [EXPLORE],
      kept: [{ kind: "uncovered", environments: [LAUNCH], covered: [] }],
    });
    expect(ruleOf(move, "payments_api__get_invoice")).toMatchObject({
      copiedTo: [EXPLORE],
      kept: [{ kind: "followed", environments: [LAUNCH] }],
    });
    expect(move.root).toBe(ROOT);
    expectSameRulings({ root: ROOT, environments: list, move });

    // A move that covers Launch too takes the rule out of the root.
    const both = planned({
      root: ROOT,
      environments: list,
      scope: [
        { key: EXPLORE, prefix: "payments_api" },
        { key: LAUNCH, prefix: "payments_api" },
      ],
    });
    expect(ruleOf(both, "payments_api__refund_payment")).toMatchObject({
      copiedTo: [EXPLORE],
      kept: [],
    });
    expect(both.root).not.toContain("payments_api__refund_payment");
    expectSameRulings({ root: ROOT, environments: list, move: both });
  });

  test("moves of one environment at a time take a rule out of the root with the last of them", () => {
    const first = planned({
      root: ROOT,
      environments: environments(),
      scope: [{ key: LAUNCH, prefix: "payments_api" }],
    });
    expect(first.root).toBe(ROOT);

    // Launch holds the rules as the first move left them.
    const list = environments({ [LAUNCH]: first.levels.get(LAUNCH) });
    const second = planned({
      root: ROOT,
      environments: list,
      scope: [{ key: EXPLORE, prefix: "payments_api" }],
    });
    for (const name of [
      "payments_api__get_invoice",
      "payments_api__refund_payment",
    ])
      expect(ruleOf(second, name)).toMatchObject({
        copiedTo: [EXPLORE],
        kept: [],
      });
    expect(second.root).not.toContain("payments_api__");
    expectSameRulings({ root: ROOT, environments: list, move: second });
  });

  test("two environments with their own rule each leave the other outside a move of one, which says so, and one move of both takes the rule out", () => {
    const own = (requirement: string) => `[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["${requirement}"] }
`;
    const list = environments({
      [EXPLORE]: own("blocked"),
      [LAUNCH]: own("human-approval"),
    });
    const one = planned({
      root: ROOT,
      environments: list,
      scope: [{ key: EXPLORE, prefix: "payments_api" }],
    });
    // Explore has its own rule too: a move of Launch alone would name it.
    expect(ruleOf(one, "payments_api__refund_payment")).toMatchObject({
      copiedTo: [],
      kept: [{ kind: "uncovered", environments: [LAUNCH], covered: [EXPLORE] }],
    });
    expect(one.root).toBe(ROOT);

    const both = planned({
      root: ROOT,
      environments: list,
      scope: [
        { key: EXPLORE, prefix: "payments_api" },
        { key: LAUNCH, prefix: "payments_api" },
      ],
    });
    expect(ruleOf(both, "payments_api__refund_payment").kept).toEqual([]);
    expect(both.root).not.toContain("payments_api__refund_payment");
    expectSameRulings({ root: ROOT, environments: list, move: both });
  });

  test("two root rules of one name leave together with the last move of one environment at a time", () => {
    const root = `[policy]
version = 2

[[policy.tool]]
name = "payments_api__refund_payment"
requires = { trust = "trusted" }

# Never read: the rule above has its name.
[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["blocked"] }
`;
    const first = planned({
      root,
      environments: environments(),
      scope: [{ key: LAUNCH, prefix: "payments_api" }],
    });
    expect(first.root).toBe(root);
    const list = environments({ [LAUNCH]: first.levels.get(LAUNCH) });
    const second = planned({
      root,
      environments: list,
      scope: [{ key: EXPLORE, prefix: "payments_api" }],
    });
    expect(second.rules.map(({ kept }) => kept)).toEqual([[], []]);
    expect(second.root).not.toContain("payments_api__refund_payment");
    expectSameRulings({ root, environments: list, move: second });
  });

  test("a move of every server's rules takes a rule from an environment it leaves out, as it did before moves of one environment kept it", () => {
    // The caller may not read Launch, which has its own refund rule.
    const list = environments({
      [LAUNCH]: `[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["human-approval"] }
`,
    });
    const move = planned({
      root: ROOT,
      environments: list,
      scope: everyServer(list).filter(({ key }) => key !== LAUNCH),
      everything: true,
    });
    expect(ruleOf(move, "payments_api__refund_payment")).toMatchObject({
      copiedTo: [EXPLORE],
      kept: [],
    });
    expect(move.root).not.toContain("payments_api__refund_payment");
    expectSameRulings({ root: ROOT, environments: list, move });
  });

  test("a rule that reaches only an environment the move leaves alone, which holds it already, is not told about", () => {
    const root = `${ROOT}
[[policy.tool]]
name = "billing__charge"
requires = { trust = "trusted" }
`;
    const list = [
      ...environments(),
      {
        key: "sandbox",
        level: `[[policy.tool]]
name = "billing__charge"
requires = { trust = "trusted" }
`,
        servers: ["billing"],
      },
    ];
    const move = planned({
      root,
      environments: list,
      scope: everyServer(list).filter(({ key }) => key !== "sandbox"),
      everything: true,
    });
    expect(move.rules.map(({ name }) => name)).not.toContain("billing__charge");
    expect(move.root).toContain('name = "billing__charge"');
  });

  test("a rule whose name reaches no live server stays, and is told about only when every server's rules move; the built-in servers' and the built-in environment's are not", () => {
    const root = `[policy]
version = 2

[[policy.tool]]
name = "archestra__run_command"
annotator = "refund-check"

[[policy.tool]]
name = "billing__charge"
delta = {}

[[policy.tool]]
name = "ledger__export"
delta = {}
`;
    const list = environments();
    const everything = planned({
      root,
      environments: list,
      everything: true,
    });
    expect(everything.rules.map(({ name, kept }) => [name, kept])).toEqual([
      ["billing__charge", [{ kind: "unreached" }]],
    ]);
    expect(everything.root).toBe(root);

    const one = planned({
      root,
      environments: list,
      scope: [{ key: LAUNCH, prefix: "payments_api" }],
    });
    expect(one.rules).toEqual([]);
  });

  test("a rule an environment's policy cannot hold stays, and so do the rules a server no environment's policy can rule follows", () => {
    const root = `[aliases.mcp]
"pay.ments" = ["payments_api"]
reporting = ["github_work", "github.v2"]

[policy]
version = 2

[[policy.tool]]
name = "pay.ments__void_payment"
delta = {}

[[policy.tool]]
name = "reporting__export"
delta = {}
`;
    const list = environments().map((environment) =>
      environment.key === LAUNCH
        ? { ...environment, untold: ["github.v2"] }
        : environment,
    );
    const move = planned({ root, environments: list });

    expect(ruleOf(move, "pay.ments__void_payment").kept).toContainEqual({
      kind: "refused",
      environment: LAUNCH,
      errors: [expect.stringContaining('"pay.ments" is not a server name')],
    });
    expect(ruleOf(move, "reporting__export")).toMatchObject({
      copiedTo: [EXPLORE, LAUNCH],
      kept: [{ kind: "untold", servers: ["github.v2"] }],
    });
    expect(move.root).toBe(root);
    expectSameRulings({ root, environments: list, move });
  });

  test("a rule that rules a client's own tool LLM proxy traffic has shown stays at the root, copied or not, under its name or one an [aliases.mcp] line binds; a client tool no rule names keeps nothing", () => {
    const root = `[aliases.mcp]
github = ["github_work"]

[policy]
version = 2

[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}

[[policy.tool]]
name = "payments_api__archive"
requires = { trust = "trusted" }

[[policy.tool]]
name = "mcp/payments_api/purge"
requires = { attention = ["blocked"] }

[[policy.tool]]
name = "github__close"
requires = { attention = ["human-approval"] }
`;
    const list = environments();
    const move = planned({
      root,
      environments: list,
      clientTools: new Set([
        "payments_api__archive",
        "payments_api__purge",
        "github_work__close",
        "workbench__read_document",
      ]),
    });
    expect(
      move.rules.map(({ name, copiedTo, kept }) => [name, copiedTo, kept]),
    ).toEqual([
      ["payments_api__get_invoice", [EXPLORE, LAUNCH], []],
      [
        "payments_api__archive",
        [EXPLORE, LAUNCH],
        [{ kind: "client_tool", tools: ["payments_api__archive"] }],
      ],
      [
        "mcp/payments_api/purge",
        [EXPLORE, LAUNCH],
        [{ kind: "client_tool", tools: ["payments_api__purge"] }],
      ],
      [
        "github__close",
        [EXPLORE, LAUNCH],
        [{ kind: "client_tool", tools: ["github_work__close"] }],
      ],
    ]);
    expect(move.root).not.toContain("payments_api__get_invoice");
    for (const kept of [
      "payments_api__archive",
      "mcp/payments_api/purge",
      "github__close",
    ])
      expect(move.root).toContain(kept);
    expectSameRulings({ root, environments: list, move });
  });

  test("a rule routed to an annotator an environment's policy declares under the same name stays at the root for that environment, which would route it to its own", () => {
    // Launch's own refund-check reviews its exports; refunds go to the root's.
    const launch = `[[policy.annotator]]
name = "refund-check"
builtin = "archestra"
audiences = ["self"]

[[policy.tool]]
name = "payments_api__export_ledger"
annotator = "refund-check"
`;
    const list = environments({ [LAUNCH]: launch });
    const move = planned({ root: ROOT, environments: list });

    expect(ruleOf(move, "payments_api__refund_payment")).toMatchObject({
      copiedTo: [EXPLORE],
      kept: [
        {
          kind: "refused",
          environment: LAUNCH,
          errors: [
            "It routes calls to the annotator refund-check, and this environment's policy declares its own annotator of that name: there, calls would go to that one. Rename one of the two annotators.",
          ],
        },
      ],
    });
    expect(move.levels.get(LAUNCH) ?? launch).not.toContain(
      "payments_api__refund_payment",
    );
    expect(move.root).toContain('name = "payments_api__refund_payment"');
    expectSameRulings({ root: ROOT, environments: list, move });
  });

  test("the wildcard and a host's tools hold no rule back", () => {
    const root = `[policy]
version = 2

[[policy.tool]]
name = "*"
annotator = "refund-check"

[[policy.tool]]
name = "host/archestra/Bash(command:*git push*)"
requires = { attention = ["human-approval"] }

[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}
`;
    const list = environments();
    const move = planned({ root, environments: list });
    expect(ruleOf(move, "payments_api__get_invoice")).toMatchObject({
      copiedTo: [EXPLORE, LAUNCH],
      kept: [],
    });
    expectSameRulings({ root, environments: list, move });
  });
});

describe("the built-in environment's servers, whose policy the root is", () => {
  const root = `[policy]
version = 2

# Exports are checked first.
[[policy.tool]]
name = "ledger__export"
requires = { trust = "trusted" }

[policy.deployment]
confined_results = ["ledger__export"]
`;

  test("a rule for a server only the built-in environment holds is in its place: nothing moves and nothing is said about it", () => {
    const list = environments();
    for (const everything of [true, false]) {
      const move = planned({ root, environments: list, everything });
      expect(move).toEqual({
        root,
        levels: new Map(),
        rules: [],
        carried: [],
      });
    }
    // With no other environment at all, the same.
    expect(planned({ root, environments: [], everything: true })).toEqual({
      root,
      levels: new Map(),
      rules: [],
      carried: [],
    });
  });

  test("a rule for a server the built-in environment and another both hold is copied into the other and stays in the root", () => {
    const list = [
      ...environments(),
      { key: "sandbox", level: "", servers: ["ledger"] },
    ];
    for (const params of [
      { everything: true },
      { scope: [{ key: "sandbox", prefix: "ledger" }] },
    ]) {
      const move = planned({ root, environments: list, ...params });
      expect(Object.fromEntries(move.levels)).toEqual({
        sandbox: `# Exports are checked first.
[[policy.tool]]
name = "ledger__export"
requires = { trust = "trusted" }

[policy.deployment]
confined_results = ["ledger__export"]
`,
      });
      expect(move.root).toBe(root);
      expect(move.rules).toEqual([
        {
          index: 0,
          name: "ledger__export",
          server: null,
          copiedTo: ["sandbox"],
          kept: [{ kind: "default", servers: ["ledger"] }],
        },
      ]);
      expect(move.carried).toEqual([{ key: "sandbox", prefix: "ledger" }]);
      expectSameRulings({ root, environments: list, move });
    }

    // Once the other environment holds its copy, a later move finds
    // nothing to write, and the rule still stays for the built-in one.
    const first = planned({ root, environments: list, everything: true });
    const again = planned({
      root,
      environments: list.map((environment) => ({
        ...environment,
        level: first.levels.get(environment.key) ?? environment.level,
      })),
      everything: true,
    });
    expect(again.levels.size).toBe(0);
    expect(again.root).toBe(root);
    expect(again.carried).toEqual([]);
  });

  test("a rule for a server only other environments hold is copied into each and leaves the root", () => {
    const list = [
      ...environments(),
      { key: "sandbox", level: "", servers: ["ledger"] },
    ];
    const move = planned({
      root,
      environments: list,
      everything: true,
      defaultServers: [],
    });
    expect([...move.levels.keys()]).toEqual(["sandbox"]);
    expect(move.rules).toEqual([
      {
        index: 0,
        name: "ledger__export",
        server: null,
        copiedTo: ["sandbox"],
        kept: [],
      },
    ]);
    expect(move.root).toBe("[policy]\nversion = 2\n");
    expectSameRulings({
      root,
      environments: list,
      move,
      defaultServers: [],
    });
  });

  test("a name an [aliases.mcp] line of the root binds to a built-in environment's server keeps its rule in the root too", () => {
    const aliased = `[aliases.mcp]
books = ["ledger", "payments_api"]

[policy]
version = 2

[[policy.tool]]
name = "books__export"
requires = { trust = "trusted" }
`;
    const list = environments();
    const move = planned({
      root: aliased,
      environments: list,
      scope: [
        { key: EXPLORE, prefix: "payments_api" },
        { key: LAUNCH, prefix: "payments_api" },
      ],
    });
    expect(ruleOf(move, "books__export")).toMatchObject({
      copiedTo: [EXPLORE, LAUNCH],
      kept: [{ kind: "default", servers: ["ledger"] }],
    });
    expect(move.root).toBe(aliased);
    expectSameRulings({ root: aliased, environments: list, move });
  });
});

// ===

function planned(params: {
  root: string;
  environments: MoveEnvironment[];
  scope?: Array<{ key: string; prefix: string }>;
  everything?: boolean;
  clientTools?: ReadonlySet<string>;
  defaultServers?: readonly string[];
}): RootRulesMove {
  const move = plannedRootRulesMove({
    root: params.root,
    environments: params.environments,
    defaultServers: params.defaultServers ?? DEFAULT_SERVERS,
    scope: params.scope ?? everyServer(params.environments),
    everything: params.everything,
    shared: ["archestra"],
    clientTools: params.clientTools,
  });
  if (move === null) throw new Error("The move was refused");
  return move;
}

function ruleOf(move: RootRulesMove, name: string) {
  const rule = move.rules.find((entry) => entry.name === name);
  if (!rule) throw new Error(`${name} is not among the move's rules`);
  return rule;
}

/**
 * The move rules every call the same way: in each environment, the built-in
 * one too, the composed policy as it follows it gives each tool of each of
 * its servers the same rules in the same order, before and after.
 */
function expectSameRulings(params: {
  root: string;
  environments: readonly MoveEnvironment[];
  move: RootRulesMove;
  defaultServers?: readonly string[];
}) {
  const { move } = params;
  const list = params.environments;
  const before = composed(
    list,
    (environment) => environment.level,
    params.root,
  );
  const after = composed(
    list,
    (environment) => move.levels.get(environment.key) ?? environment.level,
    move.root,
  );
  const builtIn = {
    key: "default",
    servers: params.defaultServers ?? DEFAULT_SERVERS,
  };
  const outcome = (
    policy: ReturnType<typeof composed>,
    key: string,
    servers: readonly string[],
    server: string,
    tool: string,
  ) =>
    callOutcome({
      view: policy.views.get(key) as string,
      composed: policy.content,
      // A server composition tells apart is ruled under its identity.
      ruledAs:
        policy.keys.includes(key) && servers.includes(server)
          ? `${server}.${key}`
          : server,
      server,
      tool,
    });
  for (const environment of [builtIn, ...list])
    for (const server of environment.servers)
      for (const tool of TOOLS[server as keyof typeof TOOLS] ?? [])
        expect(
          outcome(after, environment.key, environment.servers, server, tool),
          `${server}__${tool} in ${environment.key}`,
        ).toEqual(
          outcome(before, environment.key, environment.servers, server, tool),
        );
}

/**
 * The composed policy, with each environment's view of it, the built-in
 * one's too.
 */
function composed(
  list: readonly MoveEnvironment[],
  level: (environment: MoveEnvironment) => string,
  root: string,
) {
  const lowered = lowerEnvironmentLevels({
    root,
    levels: list.map((environment) => ({
      key: environment.key,
      content: level(environment),
      servers: environment.servers,
    })),
  });
  return {
    content: lowered.content,
    keys: lowered.keys,
    views: new Map(
      ["default", ...list.map((environment) => environment.key)].map((key) => [
        key,
        environmentView({ composed: lowered.content, key, keys: lowered.keys }),
      ]),
    ),
  };
}
