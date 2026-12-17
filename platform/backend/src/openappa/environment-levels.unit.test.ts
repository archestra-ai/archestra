import { parse } from "smol-toml";
import { describe, expect, test } from "vitest";
import { boundIdentities, environmentTool } from "./environment-identities";
import { DEFAULT_ENVIRONMENT_KEY } from "./environment-key";
import {
  environmentLevelErrors,
  environmentView,
  holdsOverrides,
  levelBatteries,
  levelNamespaces,
  levelWarnings,
  lowerEnvironmentLevels,
  scopeBatteryPolicy,
} from "./environment-levels";

const LAUNCH = "1a2efd78-e515-4d1a-a896-63031775fdb0";
const EXPLORE = "49270199-e957-48f1-ae29-9d72e9685870";

type Document = {
  aliases?: { mcp?: Record<string, string[]> };
  server_aliases?: Record<string, string[]>;
  policy: {
    tool: Array<{ name: string; server?: string; annotator?: string }>;
    annotator?: Array<{ name: string }>;
    deployment?: { confined_results?: string[] };
  };
};

const ROOT = `[policy]
version = 2

[[policy.tool]]
name = "payments_api__refund_payment"
delta = {}

[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}
`;

const lowered = (params: Parameters<typeof lowerEnvironmentLevels>[0]) => {
  const result = lowerEnvironmentLevels(params);
  return { ...result, document: parse(result.content) as Document };
};

describe("what an environment's level may hold", () => {
  test("rules for MCP servers' tools, their annotators, confined results and alias lines", () => {
    expect(
      environmentLevelErrors(`[aliases.mcp]
payments = ["payments_api"]

[policy]
version = 2

[policy.deployment]
confined_results = ["payments__export"]

[[policy.annotator]]
name = "refund-check"
builtin = "archestra"

[[policy.tool]]
name = "payments__refund_payment"
annotator = "refund-check"

[[policy.tool]]
name = "payments__export"
delta = {}

[[policy.tool]]
name = "mcp/payments/list(limit:*)"
delta = {}

[[policy.tool]]
name = "get_invoice"
server = "payments"
delta = {}
`),
    ).toEqual([]);
    expect(environmentLevelErrors("")).toEqual([]);
    expect(environmentLevelErrors("# nothing of its own yet\n")).toEqual([]);
  });

  test("everything every environment follows is refused, with where it belongs", () => {
    const text = `include = ["batteries/github"]

[credentials]
GITHUB_TOKEN = "github"

[aliases.host]
claude-code = ["archestra"]

[policy]
version = 3

[policy.audience]
internal = ["archestra:members"]

[policy.deployment]
context_control = true

[[policy.authority]]
name = "legal"

[[policy.tool]]
name = "Bash"
delta = {}

[[policy.tool]]
name = "*"
annotator = "noop"

[[policy.tool]]
name = "payments.launch__refund"
delta = {}
`;
    // Each refusal names the built-in environment as the organization does.
    const holds =
      "An environment's own policy holds rules for its MCP servers' tools, the annotators those rules name, [aliases.mcp] lines, and the bundled batteries it connects.";
    expect(environmentLevelErrors(text, { defaultName: "Main" })).toEqual([
      `[credentials] is set in Main's policy, which every other environment follows. ${holds}`,
      `[aliases.host] is set in Main's policy, which every other environment follows. ${holds}`,
      "[policy] version must be 2, as in Main's policy.",
      `policy.audience is set in Main's policy, which every other environment follows. ${holds}`,
      `[[policy.authority]] is set in Main's policy, which every other environment follows. ${holds}`,
      `[[policy.tool]] "Bash": an environment's policy holds rules for its MCP servers' tools, named <server>__<tool>. A rule for any other tool belongs in Main's policy.`,
      `[[policy.tool]] "*": an environment's policy holds rules for its MCP servers' tools, named <server>__<tool>. A rule for any other tool belongs in Main's policy.`,
      expect.stringContaining('"payments.launch" is not a server name'),
      `policy.deployment.context_control is set in Main's policy, which every other environment follows. ${holds}`,
      `include "batteries/github": an environment's own policy includes bundled batteries only, as batteries/<name>/appa.toml. An uploaded battery is included in Main's policy, and bound to this environment's servers with an [aliases.mcp] line here.`,
    ]);
    // Without its name at hand, it is named for what it is.
    expect(environmentLevelErrors(text).slice(0, 3)).toEqual([
      `[credentials] is set in the built-in environment's policy, which every other environment follows. ${holds}`,
      `[aliases.host] is set in the built-in environment's policy, which every other environment follows. ${holds}`,
      "[policy] version must be 2, as in the built-in environment's policy.",
    ]);
  });

  test("a result may be confined only for a tool the level rules", () => {
    expect(
      environmentLevelErrors(`[policy.deployment]
confined_results = ["payments__export"]
`),
    ).toEqual([
      'confined_results may list only tools this policy has a rule for; "payments__export" is not one.',
    ]);
  });

  test("a level holds overrides once it has a rule, an annotator or an alias line", () => {
    expect(holdsOverrides("")).toBe(false);
    expect(holdsOverrides("# notes\n[policy]\nversion = 2\n")).toBe(false);
    expect(holdsOverrides('[aliases.mcp]\npayments = ["payments_api"]\n')).toBe(
      true,
    );
    expect(
      holdsOverrides(
        '[[policy.tool]]\nname = "payments__refund"\ndelta = {}\n',
      ),
    ).toBe(true);
    expect(
      levelNamespaces(`[aliases.mcp]
github = ["gh"]

[[policy.tool]]
name = "payments__refund"
delta = {}

[[policy.tool]]
name = "mcp/billing/charge"
delta = {}
`).sort(),
    ).toEqual(["billing", "github", "payments"]);
  });
});

describe("the root with the environments' levels written in", () => {
  test("is the root itself while no named environment holds a server or a level", () => {
    // The built-in environment has no level: the root is its policy. A text
    // under its key is not one and composes nothing, and an environment
    // without a server or a level leaves every call under its plain name.
    const result = lowerEnvironmentLevels({
      root: ROOT,
      levels: [
        {
          key: DEFAULT_ENVIRONMENT_KEY,
          content: `[[policy.tool]]
name = "payments_api__get_invoice(id:9*)"
requires = { attention = ["human-approval"] }
`,
          servers: ["payments_api"],
        },
        { key: LAUNCH, content: "# nothing yet\n", servers: [] },
      ],
    });
    expect(result.content).toBe(ROOT);
    expect(result.keys).toEqual([]);
    expect(result.origins).toEqual([
      { key: null, index: 0 },
      { key: null, index: 1 },
    ]);
  });

  test("tells a named environment's servers apart even when its level holds nothing, so the root rules each one", () => {
    const { document, keys } = lowered({
      root: ROOT,
      levels: [{ key: LAUNCH, content: "", servers: ["payments_api", "crm"] }],
    });
    expect(keys).toEqual([LAUNCH]);
    expect(document.aliases?.mcp).toEqual({
      payments_api: ["payments_api", `payments_api.${LAUNCH}`],
      crm: ["crm", `crm.${LAUNCH}`],
    });
    expect(document.policy.tool.map((rule) => rule.name)).toEqual([
      "payments_api__refund_payment",
      "payments_api__get_invoice",
    ]);
  });

  test("an environment's rules come first under its own servers' identities, and the root's cover the rest", () => {
    const { document, origins, keys } = lowered({
      root: ROOT,
      levels: [
        {
          key: LAUNCH,
          content: `[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["blocked"] }
`,
          servers: ["payments_api"],
        },
        { key: EXPLORE, content: "", servers: ["payments_api"] },
      ],
    });
    expect(keys).toEqual([LAUNCH, EXPLORE].sort());
    expect(document.policy.tool.map((rule) => rule.name)).toEqual([
      `payments_api.${LAUNCH}__refund_payment`,
      "payments_api__refund_payment",
      "payments_api__get_invoice",
    ]);
    expect(origins).toEqual([
      { key: LAUNCH, index: 0 },
      { key: null, index: 0 },
      { key: null, index: 1 },
    ]);
    // The root's rules reach every environment's server of that name.
    expect(document.aliases?.mcp?.payments_api).toEqual([
      "payments_api",
      `payments_api.${LAUNCH}`,
      `payments_api.${EXPLORE}`,
    ]);
  });

  test("a server of one name in a named environment and in the built-in one: the named one is ruled under its identity, its own rules first and the root's bound to it, and the built-in one's by the root under the plain name", () => {
    const launchRule = `[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["blocked"] }
`;
    const { content, document, origins, keys } = lowered({
      root: ROOT,
      levels: [
        { key: LAUNCH, content: launchRule, servers: ["payments_api"] },
        // The built-in environment holds a server of that name too. It has
        // no level: what is passed under its key composes nothing.
        {
          key: DEFAULT_ENVIRONMENT_KEY,
          content: `[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["human-approval"] }
`,
          servers: ["payments_api"],
        },
      ],
    });
    // Exactly what composes without anything under the built-in key.
    expect(content).toBe(
      lowerEnvironmentLevels({
        root: ROOT,
        levels: [
          { key: LAUNCH, content: launchRule, servers: ["payments_api"] },
        ],
      }).content,
    );
    expect(keys).toEqual([LAUNCH]);
    // Launch's own rule first, under its identity, then the root's two under
    // the plain name, which the alias line binds to Launch's server as well.
    expect(document.policy.tool.map((rule) => rule.name)).toEqual([
      `payments_api.${LAUNCH}__refund_payment`,
      "payments_api__refund_payment",
      "payments_api__get_invoice",
    ]);
    expect(origins).toEqual([
      { key: LAUNCH, index: 0 },
      { key: null, index: 0 },
      { key: null, index: 1 },
    ]);
    expect(document.aliases?.mcp).toEqual({
      payments_api: ["payments_api", `payments_api.${LAUNCH}`],
    });
    // A call of Launch's server is ruled under the identity, and one of the
    // built-in environment's under the plain name, which only the root's
    // rules are written for.
    const bound = boundIdentities(content);
    expect(
      environmentTool({
        tool: "payments_api__refund_payment",
        environmentKey: LAUNCH,
        bound,
      }),
    ).toBe(`payments_api.${LAUNCH}__refund_payment`);
    expect(
      environmentTool({
        tool: "payments_api__refund_payment",
        environmentKey: DEFAULT_ENVIRONMENT_KEY,
        bound,
      }),
    ).toBe("payments_api__refund_payment");
    expect(content).not.toContain(`.${DEFAULT_ENVIRONMENT_KEY}`);
  });

  test("a rule names its server in any of the three spellings, selectors kept", () => {
    const { document } = lowered({
      root: "[policy]\nversion = 2\n",
      levels: [
        {
          key: LAUNCH,
          content: `[[policy.tool]]
name = "mcp/payments_api/refund(amount:1*)"
delta = {}

[[policy.tool]]
name = "get_invoice"
server = "payments_api"
delta = {}

[[policy.tool]]
name = "payments_api__list"
delta = {}
`,
          servers: ["payments_api"],
        },
      ],
    });
    expect(
      document.policy.tool.map(({ name, server }) => ({ name, server })),
    ).toEqual([
      {
        name: `mcp/payments_api.${LAUNCH}/refund(amount:1*)`,
        server: undefined,
      },
      { name: "get_invoice", server: `payments_api.${LAUNCH}` },
      { name: `payments_api.${LAUNCH}__list`, server: undefined },
    ]);
  });

  test("an environment's alias line binds a name to its own servers, for its rules and the root's alike, ahead of the root's line", () => {
    const { document } = lowered({
      root: `include = ["batteries/github"]

[aliases.mcp]
github = ["gh"]

[policy]
version = 2

[[policy.tool]]
name = "payments__refund"
delta = {}
`,
      levels: [
        // Launch names its servers differently: the battery and the root's
        // payments rules govern them through its own lines.
        {
          key: LAUNCH,
          content: `[aliases.mcp]
github = ["github_enterprise"]
payments = ["payments_v2"]

[[policy.tool]]
name = "payments__refund"
requires = { attention = ["human-approval"] }
`,
          servers: ["gh", "github_enterprise", "payments_v2"],
        },
        // Explore follows the root's lines.
        { key: EXPLORE, content: "", servers: ["gh", "payments"] },
      ],
    });
    expect(document.aliases?.mcp).toEqual({
      github: ["gh", `github_enterprise.${LAUNCH}`, `gh.${EXPLORE}`],
      payments: ["payments", `payments_v2.${LAUNCH}`, `payments.${EXPLORE}`],
      // Each server told apart answers to its own name too.
      gh: ["gh", `gh.${LAUNCH}`, `gh.${EXPLORE}`],
      github_enterprise: ["github_enterprise", `github_enterprise.${LAUNCH}`],
      payments_v2: ["payments_v2", `payments_v2.${LAUNCH}`],
      // Launch's own rules under the name it binds.
      [`payments.${LAUNCH}`]: [`payments_v2.${LAUNCH}`],
    });
    expect(document.policy.tool.map((rule) => rule.name)).toEqual([
      `payments.${LAUNCH}__refund`,
      "payments__refund",
    ]);
  });

  test("a name that stands for no server of the environment rules nothing there", () => {
    const { document, origins } = lowered({
      root: `[aliases.mcp]
billing = ["billing_api"]

[policy]
version = 2
`,
      levels: [
        {
          key: LAUNCH,
          // The root binds billing to a server Launch does not hold.
          content: `[[policy.tool]]
name = "billing__charge"
delta = {}

[[policy.tool]]
name = "crm__read"
delta = {}
`,
          servers: ["crm"],
        },
      ],
    });
    expect(document.policy.tool.map((rule) => rule.name)).toEqual([
      `crm.${LAUNCH}__read`,
    ]);
    expect(origins).toEqual([{ key: LAUNCH, index: 1 }]);
    expect(document.aliases?.mcp?.billing).toEqual(["billing_api"]);
  });

  test("a server whose own name the environment binds elsewhere is still told apart", () => {
    const { document } = lowered({
      root: ROOT,
      levels: [
        {
          key: LAUNCH,
          content: '[aliases.mcp]\npayments_api = ["payments_v2"]\n',
          servers: ["payments_api", "payments_v2"],
        },
      ],
    });
    // The root's payments_api rules reach payments_v2 in Launch, and
    // Launch's payments_api server is ruled under an identity nothing binds.
    expect(document.aliases?.mcp).toEqual({
      payments_api: ["payments_api", `payments_v2.${LAUNCH}`],
      payments_v2: ["payments_v2", `payments_v2.${LAUNCH}`],
      [`payments_api.${LAUNCH}`]: [`payments_api.${LAUNCH}`],
    });
  });

  test("an environment's annotators are its own, and its confined results name its identities", () => {
    const { document, routedAnnotators } = lowered({
      root: `[policy]
version = 2

[policy.deployment]
confined_results = ["archestra__search"]

[[policy.annotator]]
name = "shared-check"
builtin = "archestra"
`,
      levels: [
        {
          key: LAUNCH,
          content: `[policy.deployment]
confined_results = ["payments_api__export"]

[[policy.annotator]]
name = "refund-check"
builtin = "archestra"

[[policy.tool]]
name = "payments_api__refund"
annotator = "refund-check"

[[policy.tool]]
name = "payments_api__export"
annotator = "shared-check"
`,
          servers: ["payments_api"],
        },
      ],
    });
    expect(document.policy.annotator?.map((entry) => entry.name)).toEqual([
      "shared-check",
      `refund-check.${LAUNCH}`,
    ]);
    expect(
      document.policy.tool.map(({ name, annotator }) => ({ name, annotator })),
    ).toEqual([
      {
        name: `payments_api.${LAUNCH}__refund`,
        annotator: `refund-check.${LAUNCH}`,
      },
      { name: `payments_api.${LAUNCH}__export`, annotator: "shared-check" },
    ]);
    expect(document.policy.deployment?.confined_results).toEqual([
      "archestra__search",
      `payments_api.${LAUNCH}__export`,
    ]);
    // What the level routes to and does not declare: the root's, or a battery's.
    expect(routedAnnotators).toEqual(["shared-check"]);
  });

  test("written rules stay ahead of every server file's: levels, root, the levels' files, the root's files", () => {
    const written = `[policy]
version = 2

[[policy.tool]]
name = "payments_api__refund"
delta = {}
`;
    const levelWritten = `[[policy.tool]]
name = "payments_api__refund"
requires = { attention = ["blocked"] }
`;
    const { document, origins } = lowered({
      root: `${written}
[[policy.tool]]
name = "payments_api__from_root_file"
delta = {}
`,
      written,
      levels: [
        {
          key: LAUNCH,
          content: `${levelWritten}
[[policy.tool]]
name = "payments_api__from_level_file"
delta = {}
`,
          written: levelWritten,
          servers: ["payments_api"],
        },
      ],
    });
    expect(document.policy.tool.map((rule) => rule.name)).toEqual([
      `payments_api.${LAUNCH}__refund`,
      "payments_api__refund",
      `payments_api.${LAUNCH}__from_level_file`,
      "payments_api__from_root_file",
    ]);
    expect(origins).toEqual([
      { key: LAUNCH, index: 0 },
      { key: null, index: 0 },
      { key: LAUNCH, index: 1 },
      { key: null, index: 1 },
    ]);
  });

  test("a root that binds servers the earlier way keeps its spelling", () => {
    const { document } = lowered({
      root: `[server_aliases]
github = ["gh"]

[policy]
version = 2
`,
      levels: [{ key: LAUNCH, content: "", servers: ["gh"] }],
    });
    expect(document.aliases).toBeUndefined();
    expect(document.server_aliases).toEqual({
      github: ["gh", `gh.${LAUNCH}`],
      gh: ["gh", `gh.${LAUNCH}`],
    });
  });
});

describe("a composed policy as one environment follows it", () => {
  const { content: composed, keys } = lowerEnvironmentLevels({
    root: `[aliases.mcp]
github = ["gh"]

[policy]
version = 2

[policy.deployment]
confined_results = ["payments_api__export"]

[[policy.tool]]
name = "payments_api__refund"
delta = {}

[[policy.tool]]
name = "mcp/github/create_issue"
delta = {}
`,
    levels: [
      {
        key: LAUNCH,
        content: `[policy.deployment]
confined_results = ["payments_api__refund"]

[[policy.annotator]]
name = "refund-check"
builtin = "archestra"

[[policy.tool]]
name = "payments_api__refund"
annotator = "refund-check"
`,
        servers: ["payments_api"],
      },
      { key: EXPLORE, content: "", servers: ["payments_api", "gh"] },
    ],
  });
  const view = (key: string) =>
    parse(environmentView({ composed, key, keys })) as Document;

  test("shows its own rules first under its servers' plain names, and leaves other environments' out", () => {
    const launch = view(LAUNCH);
    expect(
      launch.policy.tool.map(({ name, annotator }) => ({ name, annotator })),
    ).toEqual([
      { name: "payments_api__refund", annotator: "refund-check" },
      { name: "payments_api__refund", annotator: undefined },
    ]);
    expect(launch.policy.annotator?.map((entry) => entry.name)).toEqual([
      "refund-check",
    ]);
    expect(launch.policy.deployment?.confined_results).toEqual([
      "payments_api__export",
      "payments_api__refund",
    ]);
    // Launch holds no server the github battery is bound to.
    expect(launch.aliases).toBeUndefined();
  });

  test("an environment without a level of its own, and the built-in one, read the root's rules", () => {
    for (const key of [EXPLORE, DEFAULT_ENVIRONMENT_KEY]) {
      const document = view(key);
      expect(document.policy.tool.map((rule) => rule.name)).toEqual([
        "payments_api__refund",
        "mcp/github/create_issue",
      ]);
      expect(document.policy.annotator).toBeUndefined();
      expect(document.aliases?.mcp).toEqual({ github: ["gh"] });
      expect(document.policy.deployment?.confined_results).toEqual([
        "payments_api__export",
      ]);
    }
  });
});

describe("what a level's author is told about a valid text", () => {
  test("a name no server of the environment answers to, and a line that binds none", () => {
    expect(
      levelWarnings({
        content: `[aliases.mcp]
github = ["github_enterprise"]

[[policy.tool]]
name = "payments__refund"
delta = {}

[[policy.tool]]
name = "crm__read"
delta = {}

[[policy.tool]]
name = "billing__charge"
delta = {}
`,
        servers: ["crm", "billing_api"],
        rootAliases: new Map([["billing", ["billing_api"]]]),
      }),
    ).toEqual([
      '[aliases.mcp] "github": no MCP server in this environment has tools that start with "github_enterprise". The line binds nothing until one is installed here.',
      'No MCP server in this environment answers to "payments": the rules written for it apply once one is installed here.',
    ]);
  });
});

describe("the batteries an environment connects for its own servers", () => {
  test("a level may include a bundled battery, which counts as something of its own; an uploaded one stays the policy's", () => {
    const bundled = 'include = ["mcp/*.toml", "batteries/github/appa.toml"]\n';
    expect(environmentLevelErrors(bundled)).toEqual([]);
    expect(levelBatteries(bundled)).toEqual(["github"]);
    expect(holdsOverrides(bundled)).toBe(true);
    expect(holdsOverrides('include = ["mcp/*.toml"]\n')).toBe(false);

    const uploaded = `include = ["batteries/github@sha256-${"a".repeat(64)}/appa.toml"]\n`;
    expect(environmentLevelErrors(uploaded, { defaultName: "Main" })).toEqual([
      expect.stringContaining("includes bundled batteries only"),
    ]);
    expect(levelBatteries(uploaded)).toEqual([]);
  });

  test("a battery's server rules are written once per environment under that environment's name, and the rest once", () => {
    const scoped = parse(
      scopeBatteryPolicy({
        keys: [EXPLORE, LAUNCH],
        policy: `[policy]
version = 2

[policy.deployment]
confined_results = ["mcp/github/get_file_contents"]

[[policy.annotator]]
name = "github.visibility"

[[policy.tool]]
name = "mcp/github/get_file_contents(path:*.env)"
annotator = "github.visibility"

[[policy.tool]]
name = "host/claude-code/Bash"
delta = {}
`,
      }),
    ) as Document;
    expect(scoped.policy.tool).toEqual([
      {
        name: `mcp/github.${EXPLORE}/get_file_contents(path:*.env)`,
        annotator: "github.visibility",
      },
      {
        name: `mcp/github.${LAUNCH}/get_file_contents(path:*.env)`,
        annotator: "github.visibility",
      },
      { name: "host/claude-code/Bash", delta: {} },
    ]);
    // The annotator it declares stays one, under its own name.
    expect(scoped.policy.annotator).toEqual([{ name: "github.visibility" }]);
  });

  test("a battery only an environment connects is added to the root's includes and bound to that environment's servers under its own name", () => {
    const { document, content } = lowered({
      root: ROOT,
      levels: [
        // Launch's server has another name: its own line says so.
        {
          key: LAUNCH,
          content: `include = ["batteries/github/appa.toml"]

[aliases.mcp]
github = ["acme_github"]
`,
          servers: ["acme_github"],
        },
        // Explore's server carries the battery's own name.
        {
          key: EXPLORE,
          content: 'include = ["batteries/github/appa.toml"]\n',
          servers: ["github"],
        },
      ],
      batteries: {
        include: ["batteries/github/appa.toml"],
        scoped: [
          { namespace: "github", key: LAUNCH },
          { namespace: "github", key: EXPLORE },
        ],
      },
    });
    expect((parse(content) as { include?: string[] }).include).toEqual([
      "batteries/github/appa.toml",
    ]);
    // The name written for Launch stands for its server there. Explore's
    // server answers to the name itself: its identity needs no line.
    expect(document.aliases?.mcp?.[`github.${LAUNCH}`]).toEqual([
      `acme_github.${LAUNCH}`,
    ]);
    expect(boundIdentities(content)).toContain(`github.${EXPLORE}`);
  });

  test("without a connecting environment the root is lowered as it always was", () => {
    const levels = [{ key: LAUNCH, content: "", servers: ["payments_api"] }];
    expect(
      lowerEnvironmentLevels({
        root: ROOT,
        levels,
        batteries: { include: [], scoped: [] },
      }).content,
    ).toBe(lowerEnvironmentLevels({ root: ROOT, levels }).content);
  });
});
