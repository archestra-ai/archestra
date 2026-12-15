import { describe, expect, test } from "vitest";
import {
  clonedServerLevel,
  heldRulesGivingWay,
  movedServerLevels,
  movedServerLevelsReplacing,
  toolsGivingWay,
  nameBoundElsewhere,
  nameHeld,
  ownNames,
  renamedServerBindings,
  restoredServerGuardrails,
  unreachedRootNames,
  withNamesCommentedOut,
  withoutServerGuardrails,
} from "./level-carry-over";
import { deletedServerLabel, deletionNote } from "./policy-text";

/** The root: a rule every payments_api follows, and a battery bound to it. */
const ROOT = `[policy]
version = 2

# Refunds need a trusted caller.
[[policy.tool]]
name = "payments_api__refund_payment"
requires = { trust = "trusted" }

[aliases.mcp]
github = ["payments_api"]
`;

/** Explore's level: payments_api's own check there, beside the helpdesk's rule. */
const EXPLORE = `[[policy.annotator]]
name = "payments_api.refund-check"
builtin = "archestra"

# In Explore, refunds are checked first.
[[policy.tool]]
name = "payments_api__refund_payment"
annotator = "payments_api.refund-check"

[[policy.tool]]
name = "helpdesk__read_ticket"
delta = {}

[policy.deployment]
confined_results = ["payments_api__refund_payment", "helpdesk__read_ticket"]
`;

/** What Explore's level holds for payments_api, as a level of its own. */
const PAYMENTS_IN_EXPLORE = `[[policy.annotator]]
name = "payments_api.refund-check"
builtin = "archestra"

# In Explore, refunds are checked first.
[[policy.tool]]
name = "payments_api__refund_payment"
annotator = "payments_api.refund-check"

[policy.deployment]
confined_results = ["payments_api__refund_payment"]
`;

describe("a renamed server", () => {
  test("gets one line for each name that stood for it: the one its rules are written under, and the battery bound to it", () => {
    expect(
      renamedServerBindings({
        root: ROOT,
        level: EXPLORE,
        from: "payments_api",
        to: "payments_core",
      }),
    ).toEqual([
      { namespace: "payments_api", servers: ["payments_core"] },
      { namespace: "github", servers: ["payments_core"] },
    ]);
  });

  test("keeps the other servers a name stands for, and follows the level's own line ahead of the root's", () => {
    expect(
      renamedServerBindings({
        root: `${ROOT}billing = ["payments_api", "invoices"]\n`,
        // Here the battery is bound to the helpdesk too.
        level: `${EXPLORE}\n[aliases.mcp]\ngithub = ["helpdesk", "payments_api"]\n`,
        from: "payments_api",
        to: "payments_core",
      }),
    ).toEqual([
      { namespace: "payments_api", servers: ["payments_core"] },
      { namespace: "github", servers: ["helpdesk", "payments_core"] },
      { namespace: "billing", servers: ["payments_core", "invoices"] },
    ]);
  });

  test("gets none when its tools keep their prefix, or nothing is written for it", () => {
    expect(
      renamedServerBindings({
        root: ROOT,
        level: EXPLORE,
        from: "payments_api",
        to: "payments_api",
      }),
    ).toEqual([]);
    expect(
      renamedServerBindings({
        root: ROOT,
        level: EXPLORE,
        from: "invoices",
        to: "billing",
      }),
    ).toEqual([]);
  });

  test("is followed by the name an earlier rename left its rules under", () => {
    const level = `[[policy.tool]]
name = "payments_old__refund_payment"
delta = {}

[aliases.mcp]
payments_old = ["payments_api"]
`;
    expect(
      renamedServerBindings({
        root: "",
        level,
        from: "payments_api",
        to: "payments_core",
      }),
    ).toEqual([{ namespace: "payments_old", servers: ["payments_core"] }]);
  });
});

describe("a clone", () => {
  test("in another environment under the same name takes what its source's level holds for it, and shares the root's rules and battery as they are", () => {
    expect(
      clonedServerLevel({
        root: ROOT,
        source: EXPLORE,
        target: "",
        from: "payments_api",
        to: "payments_api",
        rootRules: "copy",
      }),
    ).toEqual({ content: PAYMENTS_IN_EXPLORE, bindings: [] });
  });

  test("in another environment under another name gets the root's rules too, written under its name after the level's, and joins the battery", () => {
    const launch = `# Launch's own rules.
[[policy.tool]]
name = "helpdesk__read_ticket"
requires = { trust = "trusted" }

[policy.deployment]
confined_results = ["helpdesk__read_ticket"]
`;
    expect(
      clonedServerLevel({
        root: ROOT,
        source: EXPLORE,
        target: launch,
        from: "payments_api",
        to: "payments_launch",
        rootRules: "copy",
      }),
    ).toEqual({
      content: `# Launch's own rules.
[[policy.tool]]
name = "helpdesk__read_ticket"
requires = { trust = "trusted" }

[policy.deployment]
confined_results = ["helpdesk__read_ticket", "payments_launch__refund_payment"]

[[policy.annotator]]
name = "payments_launch.refund-check"
builtin = "archestra"

# In Explore, refunds are checked first.
[[policy.tool]]
name = "payments_launch__refund_payment"
annotator = "payments_launch.refund-check"

# Refunds need a trusted caller.
[[policy.tool]]
name = "payments_launch__refund_payment"
requires = { trust = "trusted" }
`,
      bindings: [
        { namespace: "github", servers: ["payments_api", "payments_launch"] },
      ],
    });
  });

  test("in its source's environment gets its own copy of the level's rules and of the annotator named for its source, after the rules the level holds, then the root's", () => {
    expect(
      clonedServerLevel({
        root: ROOT,
        source: EXPLORE,
        target: EXPLORE,
        from: "payments_api",
        to: "payments_launch",
        rootRules: "copy",
      }),
    ).toEqual({
      content: `[[policy.annotator]]
name = "payments_api.refund-check"
builtin = "archestra"

# In Explore, refunds are checked first.
[[policy.tool]]
name = "payments_api__refund_payment"
annotator = "payments_api.refund-check"

[[policy.tool]]
name = "helpdesk__read_ticket"
delta = {}

[policy.deployment]
confined_results = ["payments_api__refund_payment", "helpdesk__read_ticket", "payments_launch__refund_payment"]

[[policy.annotator]]
name = "payments_launch.refund-check"
builtin = "archestra"

# In Explore, refunds are checked first.
[[policy.tool]]
name = "payments_launch__refund_payment"
annotator = "payments_launch.refund-check"

# Refunds need a trusted caller.
[[policy.tool]]
name = "payments_launch__refund_payment"
requires = { trust = "trusted" }
`,
      bindings: [
        { namespace: "github", servers: ["payments_api", "payments_launch"] },
      ],
    });
  });

  test("shares an annotator its source's rules name that is not named for the source", () => {
    const level = `[[policy.annotator]]
name = "refund-check"
builtin = "archestra"

[[policy.tool]]
name = "payments_api__refund_payment"
annotator = "refund-check"
`;
    expect(
      clonedServerLevel({
        root: "",
        source: level,
        target: level,
        from: "payments_api",
        to: "payments_launch",
        rootRules: "copy",
      }),
    ).toEqual({
      content: `${level}
[[policy.tool]]
name = "payments_launch__refund_payment"
annotator = "refund-check"
`,
      bindings: [],
    });
  });

  test("of a server with nothing written for it changes nothing", () => {
    expect(
      clonedServerLevel({
        root: ROOT,
        source: EXPLORE,
        target: EXPLORE,
        from: "invoices",
        to: "invoices_copy",
        rootRules: "copy",
      }),
    ).toEqual({ content: EXPLORE, bindings: [] });
  });

  test("is refused when its environment's level has another annotator of the name its source's rules use", () => {
    expect(
      clonedServerLevel({
        root: ROOT,
        source: EXPLORE,
        target: `[[policy.annotator]]
name = "payments_api.refund-check"
builtin = "archestra"
hint = "Launch's own check"
`,
        from: "payments_api",
        to: "payments_api",
        rootRules: "copy",
      }),
    ).toEqual({ conflict: "payments_api.refund-check" });
  });

  test("keeps an annotator its environment's level declares the same way already", () => {
    const target = `[[policy.annotator]]
name = "payments_api.refund-check"
builtin = "archestra"
`;
    expect(
      clonedServerLevel({
        root: ROOT,
        source: EXPLORE,
        target,
        from: "payments_api",
        to: "payments_api",
        rootRules: "copy",
      }),
    ).toEqual({
      content: `${target}
# In Explore, refunds are checked first.
[[policy.tool]]
name = "payments_api__refund_payment"
annotator = "payments_api.refund-check"

[policy.deployment]
confined_results = ["payments_api__refund_payment"]
`,
      bindings: [],
    });
  });
});

describe("a server moved to another environment", () => {
  test("takes what its old environment's level holds for it along, and leaves the rest there", () => {
    expect(
      movedServerLevels({
        root: ROOT,
        source: EXPLORE,
        target: "",
        prefix: "payments_api",
      }),
    ).toEqual({
      source: `[[policy.tool]]
name = "helpdesk__read_ticket"
delta = {}

[policy.deployment]
confined_results = ["helpdesk__read_ticket"]
`,
      target: PAYMENTS_IN_EXPLORE,
      bindings: [],
    });
  });

  test("leaves nothing behind in a level that held its guardrails alone", () => {
    expect(
      movedServerLevels({
        root: ROOT,
        source: PAYMENTS_IN_EXPLORE,
        target: "",
        prefix: "payments_api",
      }),
    ).toEqual({ source: "", target: PAYMENTS_IN_EXPLORE, bindings: [] });
  });

  test("asked to replace the rules its new level holds for its name, writes its own over those for the same tools, selectors included, and leaves that level's rules for its other tools and for other servers", () => {
    const target = `# Launch holds refunds back.
[[policy.tool]]
name = "payments_api__refund_payment"
requires = { trust = "trusted" }

# And large ones more so.
[[policy.tool]]
name = "payments_api__refund_payment(amount > 100)"
requires = { attention = ["blocked"] }

# Invoices are read as they are.
[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}

[[policy.tool]]
name = "helpdesk__refund_payment"
delta = {}
`;
    expect(
      movedServerLevelsReplacing({
        root: ROOT,
        source: PAYMENTS_IN_EXPLORE,
        target,
        prefix: "payments_api",
      }),
    ).toEqual({
      source: "",
      target: `# Invoices are read as they are.
[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}

[[policy.tool]]
name = "helpdesk__refund_payment"
delta = {}

[[policy.annotator]]
name = "payments_api.refund-check"
builtin = "archestra"

# In Explore, refunds are checked first.
[[policy.tool]]
name = "payments_api__refund_payment"
annotator = "payments_api.refund-check"

[policy.deployment]
confined_results = ["payments_api__refund_payment"]
`,
      bindings: [],
    });
  });

  test("asked to replace rules, a tool the level already holds the very rules for keeps them where they are written, and only a tool it holds other rules for gives way", () => {
    const source = `# Refunds wait for a person.
[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["human-approval"] }

# Exports go to internal readers.
[[policy.tool]]
name = "payments_api__export_ledger"
delta = { audience = ["internal"] }
`;
    const target = `# The same rule, under a comment of its own.
[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["human-approval"] }

[[policy.tool]]
name = "payments_api__export_ledger"
delta = {}

[[policy.tool]]
name = "helpdesk__refund_payment"
delta = {}
`;
    expect(
      movedServerLevelsReplacing({
        root: ROOT,
        source,
        target,
        prefix: "payments_api",
      }),
    ).toEqual({
      source: "",
      target: `# The same rule, under a comment of its own.
[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["human-approval"] }

[[policy.tool]]
name = "helpdesk__refund_payment"
delta = {}

# Exports go to internal readers.
[[policy.tool]]
name = "payments_api__export_ledger"
delta = { audience = ["internal"] }
`,
      bindings: [],
    });
    // Every rule it brings is held already: the level stays as it is.
    const held = `${source}
[[policy.tool]]
name = "helpdesk__refund_payment"
delta = {}
`;
    expect(
      movedServerLevelsReplacing({
        root: ROOT,
        source,
        target: held,
        prefix: "payments_api",
      }),
    ).toEqual({ source: "", target: held, bindings: [] });
  });

  test("a rule that routes to an annotator the two levels declare each its own way is not the same rule", () => {
    const rule = `[[policy.tool]]
name = "payments_api__refund_payment"
annotator = "payments_api.refund-check"
`;
    const declared = (builtin: string) => `[[policy.annotator]]
name = "payments_api.refund-check"
builtin = "${builtin}"

${rule}`;
    expect(
      toolsGivingWay({
        pairs: [
          { held: declared("archestra"), brought: declared("archestra") },
        ],
        prefix: "payments_api",
      }),
    ).toEqual(new Set());
    expect(
      toolsGivingWay({
        pairs: [{ held: declared("other"), brought: declared("archestra") }],
        prefix: "payments_api",
      }),
    ).toEqual(new Set(["refund_payment"]));
    // Held in the policy where the server brings it in its file: not the same.
    expect(
      toolsGivingWay({
        pairs: [
          { held: rule, brought: null },
          { held: null, brought: rule },
        ],
        prefix: "payments_api",
      }),
    ).toEqual(new Set(["refund_payment"]));
  });

  test("asked to replace rules where the level holds none for its tools, moves as it would have", () => {
    const target = `[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}
`;
    expect(
      movedServerLevelsReplacing({
        root: ROOT,
        source: PAYMENTS_IN_EXPLORE,
        target,
        prefix: "payments_api",
      }),
    ).toEqual(
      movedServerLevels({
        root: ROOT,
        source: PAYMENTS_IN_EXPLORE,
        target,
        prefix: "payments_api",
      }),
    );
  });

  test("stays bound to a name the root's rules reach it by, and takes the rules its old level holds under that name along as its own", () => {
    // A rename left the root's rules, and the level's, under the old name.
    const root = `[policy]
version = 2

[[policy.tool]]
name = "payments_old__refund_payment"
requires = { trust = "trusted" }
`;
    const source = `[[policy.tool]]
name = "payments_old__export_ledger"
delta = {}

[aliases.mcp]
payments_old = ["payments_api"]
`;
    expect(
      movedServerLevels({ root, source, target: "", prefix: "payments_api" }),
    ).toEqual({
      source: "",
      target: `[[policy.tool]]
name = "payments_api__export_ledger"
delta = {}
`,
      bindings: [
        {
          namespace: "payments_old",
          servers: ["payments_old", "payments_api"],
        },
      ],
    });
  });

  test("takes a table header along that it leaves nothing under, and keeps the comment that introduces what follows", () => {
    expect(
      withoutServerGuardrails({
        root: "",
        level: `[[policy.tool]]
name = "payments_api__export_ledger"
delta = {}

[policy.deployment]
# Exports stay in the session.
confined_results = ["payments_api__export_ledger"]

# Tickets are read as they are.
[[policy.tool]]
name = "helpdesk__read_ticket"
delta = {}
`,
        prefix: "payments_api",
      }),
    ).toBe(`# Tickets are read as they are.
[[policy.tool]]
name = "helpdesk__read_ticket"
delta = {}
`);
  });

  test("keeps a level's header that stood over nothing before", () => {
    expect(
      withoutServerGuardrails({
        root: "",
        level: `[policy]

[[policy.tool]]
name = "payments_api__refund_payment"
delta = {}

[[policy.tool]]
name = "helpdesk__read_ticket"
delta = {}
`,
        prefix: "payments_api",
      }),
    ).toBe(`[policy]

[[policy.tool]]
name = "helpdesk__read_ticket"
delta = {}
`);
  });
});

describe("the names that are a server's alone in its environment's level", () => {
  test("are its tool prefix and a name the level's rules reach it alone by", () => {
    const level = `[[policy.tool]]
name = "payments_old__refund_payment"
delta = {}

[[policy.tool]]
name = "shared__export_ledger"
delta = {}

[aliases.mcp]
payments_old = ["payments_api"]
shared = ["payments_api", "helpdesk"]
`;
    expect(ownNames({ root: ROOT, level, prefix: "payments_api" })).toEqual([
      "payments_api",
      "payments_old",
    ]);
  });

  test("leave out its prefix once a line binds that name to another server", () => {
    const level = `[[policy.tool]]
name = "payments_api__refund_payment"
delta = {}

[aliases.mcp]
payments_api = ["payments_core"]
`;
    expect(ownNames({ root: ROOT, level, prefix: "payments_api" })).toEqual([]);
    // The rules under it are payments_core's: they stay where they are.
    expect(
      withoutServerGuardrails({ root: ROOT, level, prefix: "payments_api" }),
    ).toBe(level);
  });
});

describe("the root's names that go with a deleted server", () => {
  const others = (environments: Array<{ level?: string; servers: string[] }>) =>
    unreachedRootNames({
      root: ROOT,
      level: EXPLORE,
      prefix: "payments_api",
      environments: environments.map(({ level, servers }) => ({
        level: level ?? "",
        servers,
      })),
    });

  test("are the ones no server in any environment answers to any more", () => {
    expect(others([{ servers: ["helpdesk"] }, { servers: [] }])).toEqual([
      "payments_api",
    ]);
  });

  test("are none while a server of that name is left in another environment", () => {
    expect(
      others([{ servers: ["helpdesk"] }, { servers: ["payments_api"] }]),
    ).toEqual([]);
  });

  test("are none while another environment's level binds the name to a server it has", () => {
    expect(
      others([
        {
          level: `[aliases.mcp]\npayments_api = ["payments_core"]\n`,
          servers: ["payments_core"],
        },
      ]),
    ).toEqual([]);
  });

  test("include a name the root's rules reached it by through its environment's own line", () => {
    const root = `[policy]
version = 2

[[policy.tool]]
name = "payments_old__refund_payment"
requires = { trust = "trusted" }
`;
    const level = `[aliases.mcp]\npayments_old = ["payments_api"]\n`;
    const names = (servers: string[]) =>
      unreachedRootNames({
        root,
        level,
        prefix: "payments_api",
        environments: [{ level: "", servers }],
      });
    expect(names([])).toEqual(["payments_api", "payments_old"]);
    // A server of the old name elsewhere still follows those rules.
    expect(names(["payments_old"])).toEqual(["payments_api"]);
  });
});

describe("a deleted server's guardrails", () => {
  const named = { name: "payments_api", environment: "Explore" };
  const note = deletionNote({
    ...named,
    actor: { name: "Ada Admin", email: "ada@example.com" },
    at: new Date("2026-11-23T21:40:21.734Z"),
  });
  const says =
    "payments_api in Explore was deleted by Ada Admin (ada@example.com) on 2026-11-23 at 21:40 UTC";

  test("are commented out in its environment's level under the note, its own annotator with them, and come back as they were", () => {
    const commented = withNamesCommentedOut({
      content: EXPLORE,
      names: ["payments_api"],
      note,
      level: true,
    });
    expect(commented).toBe(`# ${says}; commented out:
# [[policy.annotator]]
# name = "payments_api.refund-check"
# builtin = "archestra"

# In Explore, refunds are checked first.
# ${says}; commented out:
# [[policy.tool]]
# name = "payments_api__refund_payment"
# annotator = "payments_api.refund-check"

[[policy.tool]]
name = "helpdesk__read_ticket"
delta = {}

[policy.deployment]
# ${says}; left out of the next line:
confined_results = ["helpdesk__read_ticket"]
# was: confined_results = ["payments_api__refund_payment", "helpdesk__read_ticket"]
`);
    const rootCommented = withNamesCommentedOut({
      content: ROOT,
      names: ["payments_api"],
      note,
      level: false,
    });
    expect(rootCommented).toBe(`[policy]
version = 2

# Refunds need a trusted caller.
# ${says}; commented out:
# [[policy.tool]]
# name = "payments_api__refund_payment"
# requires = { trust = "trusted" }

[aliases.mcp]
# ${says}; commented out:
# github = ["payments_api"]
`);
    expect(
      restoredServerGuardrails({
        root: rootCommented as string,
        level: commented as string,
        prefix: "payments_api",
        label: deletedServerLabel(named),
      }),
    ).toEqual({ root: ROOT, level: EXPLORE });
  });

  test("stay as they are in a text that names no name of its own", () => {
    expect(
      withNamesCommentedOut({
        content: EXPLORE,
        names: [],
        note,
        level: true,
      }),
    ).toBe(EXPLORE);
  });

  test("come back in the level alone while the root has rules for its name in force again", () => {
    const commented = withNamesCommentedOut({
      content: EXPLORE,
      names: ["payments_api"],
      note,
      level: true,
    }) as string;
    const rootCommented = withNamesCommentedOut({
      content: ROOT,
      names: ["payments_api"],
      note,
      level: false,
    }) as string;
    // Someone wrote the rule again while the server was gone.
    const rewritten = `${rootCommented}
[[policy.tool]]
name = "payments_api__refund_payment"
requires = { trust = "trusted" }
`;
    expect(
      restoredServerGuardrails({
        root: rewritten,
        level: commented,
        prefix: "payments_api",
        label: deletedServerLabel(named),
      }),
    ).toEqual({ root: rewritten, level: EXPLORE });
  });
});

describe("a name a new server asks for", () => {
  test("is held where the environment's level writes rules under it or binds it, and by the root only when asked", () => {
    expect(nameHeld({ root: null, level: EXPLORE, name: "helpdesk" })).toBe(
      true,
    );
    expect(
      nameHeld({
        root: null,
        level: `[aliases.mcp]\npayments_old = ["payments_api"]\n`,
        name: "payments_old",
      }),
    ).toBe(true);
    expect(nameHeld({ root: null, level: "", name: "payments_api" })).toBe(
      false,
    );
    expect(nameHeld({ root: ROOT, level: "", name: "payments_api" })).toBe(
      true,
    );
    expect(nameHeld({ root: ROOT, level: EXPLORE, name: "invoices" })).toBe(
      false,
    );
  });

  test("is bound elsewhere when a line binds it there and rules are written under it", () => {
    const level = `[aliases.mcp]\npayments_api = ["payments_core"]\n`;
    // The root's rules under payments_api are payments_core's in this environment.
    expect(
      nameBoundElsewhere({ root: ROOT, level, name: "payments_api" }),
    ).toBe(true);
    // In an environment with no such line, the name is free to take.
    expect(
      nameBoundElsewhere({ root: ROOT, level: "", name: "payments_api" }),
    ).toBe(false);
    // A battery's namespace has no rules written under it.
    expect(nameBoundElsewhere({ root: ROOT, level: "", name: "github" })).toBe(
      false,
    );
  });
});

describe("a server leaving the built-in environment", () => {
  /** A policy with no rule of its own. */
  const POLICY = "[policy]\nversion = 2\n";
  const refunds = (requires: string) => `[[policy.tool]]
name = "payments_api__refund_payment"
${requires}
`;
  const checked = `[[policy.tool]]
name = "payments_api__get_invoice"
annotator = "payments_api.invoice-check"
`;
  const declared = (builtin: string) => `[[policy.annotator]]
name = "payments_api.invoice-check"
builtin = "${builtin}"
`;

  test("holds no other rule where its own is the very rule the policy brings, in whichever of the two files each is written", () => {
    const rule = refunds('requires = { attention = ["blocked"] }');
    // The environment's policy holds what the policy's file for the server does.
    expect(
      heldRulesGivingWay({
        held: [rule, null],
        brought: [POLICY, `[policy]\nversion = 2\n\n${rule}`],
        prefix: "payments_api",
      }),
    ).toEqual({ held: [rule, null], changed: false });
    // And the other way round.
    expect(
      heldRulesGivingWay({
        held: ["", `[policy]\nversion = 2\n\n${rule}`],
        brought: [`${POLICY}\n${rule}`, null],
        prefix: "payments_api",
      }),
    ).toMatchObject({ changed: false });
  });

  test("reads an annotator its rule routes to and does not declare from the policy, as a copy of the policy's rules is written", () => {
    const brought = `${declared("archestra")}\n${checked}`;
    expect(
      heldRulesGivingWay({
        held: [checked, null],
        brought: [brought, null],
        prefix: "payments_api",
      }),
    ).toEqual({ held: [checked, null], changed: false });
    // One it declares its own way is its own: that rule gives way, and the
    // declaration stays.
    const own = `${declared("other")}\n${checked}`;
    expect(
      heldRulesGivingWay({
        held: [own, null],
        brought: [brought, null],
        prefix: "payments_api",
      }),
    ).toEqual({ held: [declared("other"), null], changed: true });
  });

  test("gives way only for a tool it rules another way than the policy, in each file it is written in, and keeps its rules for the server's other tools and for other servers", () => {
    const listing = `[[policy.tool]]
name = "payments_api__list_payments"
delta = {}
`;
    const tickets = `[[policy.tool]]
name = "helpdesk__read_ticket"
delta = {}
`;
    expect(
      heldRulesGivingWay({
        held: [
          `${refunds("delta = {}")}\n${tickets}`,
          `[policy]\nversion = 2\n\n${refunds("delta = {}")}\n${listing}`,
        ],
        brought: [
          POLICY,
          `[policy]\nversion = 2\n\n${refunds('requires = { attention = ["blocked"] }')}`,
        ],
        prefix: "payments_api",
      }),
    ).toEqual({
      held: [tickets, `[policy]\nversion = 2\n\n${listing}`],
      changed: true,
    });
  });

  test("is null where its rules are written in a way they could not be taken out of", () => {
    expect(
      heldRulesGivingWay({
        held: [
          `[policy]\ntool = [{ name = "payments_api__refund_payment", delta = {} }]\n`,
        ],
        brought: [`${POLICY}\n${refunds('requires = { trust = "trusted" }')}`],
        prefix: "payments_api",
      }),
    ).toBeNull();
  });
});
