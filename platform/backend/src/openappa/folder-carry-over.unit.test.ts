import { describe, expect, test } from "vitest";
import { callOutcome } from "@/test/openappa-rulings";
import { environmentManifestText } from "./environment-folders";
import { serverAliases } from "./environment-identities";
import { environmentView, lowerEnvironmentLevels } from "./environment-levels";
import {
  type FolderCarryMode,
  carriedFolderFiles,
  carriedFolderTexts,
  folderCarryOverOf,
  rootCarriedOver,
  withFolderCarryOver,
} from "./folder-carry-over";
import {
  type CarryOver,
  expandRepositoryIncludes,
  serverRulesNamespace,
  toolEntries,
} from "./policy-text";

/**
 * The organization's policy: a rule for the payments API every environment
 * shares, one for GitHub under a name the root binds, one under a name
 * Explore binds to the payments API, and the root's file for it.
 */
const ROOT = `include = ["mcp/*.toml"]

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

[[policy.tool]]
name = "github__create_issue"
requires = { trust = "trusted" }

[[policy.tool]]
name = "payments__export"
requires = { trust = "trusted" }

[[policy.tool]]
name = "*"
annotator = "refund-check"
`;

const ROOT_PAYMENTS = `[policy]
version = 2

# Voids need a person.
[[policy.tool]]
name = "payments_api__void_payment"
requires = { attention = ["human-approval"] }

[[policy.tool]]
name = "payments_api__list_payments"
delta = {}
`;

/**
 * Explore's own policy: refunds pass its own annotator, their results stay
 * confined, and the root's rules under \`payments\` are the payments API's.
 */
const EXPLORE = `include = ["mcp/*.toml"]

[aliases.mcp]
payments = ["payments_api"]

[[policy.annotator]]
name = "payments_api.refund-limit"
builtin = "archestra"

# In Explore, refunds pass the limit check.
[[policy.tool]]
name = "payments_api__refund_payment"
annotator = "payments_api.refund-limit"

[policy.deployment]
confined_results = ["payments_api__refund_payment"]
`;

/** Explore's file for the payments API: voids are trusted there, the rest internal. */
const EXPLORE_PAYMENTS = `[policy]
version = 2

[[policy.tool]]
name = "payments_api__void_payment"
requires = { trust = "trusted" }

[[policy.tool]]
name = "payments_api__*"
delta = { audience = ["internal"] }
`;

const EXPLORE_KEY = "explore";
const LAUNCH_KEY = "launch";
const FOLDER = "mcp";
const ORGANIZATION = "organization-1";

/** The calls the invariant checks, by server. */
const TOOLS: Record<string, string[]> = {
  payments_api: [
    "get_invoice",
    "refund_payment",
    "void_payment",
    "list_payments",
    "export",
  ],
  billing: [
    "get_invoice",
    "refund_payment",
    "void_payment",
    "list_payments",
    "export",
  ],
  github_work: ["create_issue", "read_file"],
};

type Environment = {
  key: string;
  level: string;
  /** Its folder's server files, by prefix. */
  files: Map<string, string>;
  servers: string[];
};

type Fixture = {
  root: string;
  /** The files the root folds in, by path. */
  files: Record<string, string>;
  environments: Environment[];
};

/** The payments API and GitHub in Explore, GitHub alone in Launch. */
function fixture(
  params: {
    launch?: string;
    launchFiles?: Record<string, string>;
  } = {},
): Fixture {
  return {
    root: ROOT,
    files: { "mcp/payments_api.toml": ROOT_PAYMENTS },
    environments: [
      {
        key: EXPLORE_KEY,
        level: EXPLORE,
        files: new Map([["payments_api", EXPLORE_PAYMENTS]]),
        servers: ["payments_api", "github_work"],
      },
      {
        key: LAUNCH_KEY,
        level: params.launch ?? "",
        files: new Map(Object.entries(params.launchFiles ?? {})),
        servers: ["github_work"],
      },
    ],
  };
}

describe("carrying a server's Guardrails between environments' folders", () => {
  test("a clone into another environment under the same name takes its source environment's own rules and file to the target's folder, whose policy includes the file; the root's rules reach it by its name, and a root rule only the source's environment binds to it is copied", async () => {
    const before = fixture();
    const clone = {
      mode: "clone" as const,
      from: "payments_api",
      to: "payments_api",
      source: EXPLORE_KEY,
      target: LAUNCH_KEY,
    };
    const { after, result } = await carried(before, clone);

    expect(result.target.own).toBe(`include = ["mcp/*.toml"]

[[policy.annotator]]
name = "payments_api.refund-limit"
builtin = "archestra"

# In Explore, refunds pass the limit check.
[[policy.tool]]
name = "payments_api__refund_payment"
annotator = "payments_api.refund-limit"

[policy.deployment]
confined_results = ["payments_api__refund_payment"]

[[policy.tool]]
name = "payments_api__export"
requires = { trust = "trusted" }
`);
    expect(result.target.file).toBe(EXPLORE_PAYMENTS);
    expect(result.source).toBeNull();
    expectFollows(before, after, clone);
  });

  test("under another name, a clone gets its source environment's own rules and file under that name; the root's rules for its source reach it through the root's own carry-over in the same pull request, so its folder holds no second copy of them", async () => {
    const before = fixture();
    const clone = {
      mode: "clone" as const,
      from: "payments_api",
      to: "billing",
      source: EXPLORE_KEY,
      target: LAUNCH_KEY,
    };
    const { after, result } = await carried(before, {
      ...clone,
      rootCarry: { mode: "copy", from: "payments_api", to: "billing" },
    });

    expect(result.target.own).toBe(`include = ["mcp/*.toml"]

[[policy.annotator]]
name = "billing.refund-limit"
builtin = "archestra"

# In Explore, refunds pass the limit check.
[[policy.tool]]
name = "billing__refund_payment"
annotator = "billing.refund-limit"

[policy.deployment]
confined_results = ["billing__refund_payment"]

[[policy.tool]]
name = "billing__export"
requires = { trust = "trusted" }
`);
    expect(result.target.file).toBe(
      EXPLORE_PAYMENTS.replaceAll("payments_api__", "billing__"),
    );
    // The root's copy, read where its source's rule is read.
    expect(toolEntries(after.root).map((rule) => rule.name)).toContain(
      "billing__get_invoice",
    );
    expect(after.files["mcp/billing.toml"]).toBe(
      ROOT_PAYMENTS.replaceAll("payments_api__", "billing__"),
    );
    expectFollows(before, after, clone);
  });

  test("a rename writes the server's own rules under its new name in its environment's folder and takes them out under the old one; its file goes with it", async () => {
    const before = fixture();
    const rename = {
      mode: "rename" as const,
      from: "payments_api",
      to: "billing",
      source: EXPLORE_KEY,
      target: EXPLORE_KEY,
    };
    const { after, result } = await carried(before, {
      ...rename,
      rootCarry: { mode: "move", from: "payments_api", to: "billing" },
    });

    expect(result.target.own).toBe(`include = ["mcp/*.toml"]

[policy.deployment]
confined_results = ["billing__refund_payment"]

[[policy.annotator]]
name = "billing.refund-limit"
builtin = "archestra"

# In Explore, refunds pass the limit check.
[[policy.tool]]
name = "billing__refund_payment"
annotator = "billing.refund-limit"

[[policy.tool]]
name = "billing__export"
requires = { trust = "trusted" }
`);
    expect(result.target.file).toBe(
      EXPLORE_PAYMENTS.replaceAll("payments_api__", "billing__"),
    );
    expect(result.source).toEqual({ own: result.target.own, file: null });
    expectFollows(before, after, rename);
  });

  test("a move takes its source environment's own rules and file to the target's folder and out of the source's, and binds the root's rules the source's environment bound to it", async () => {
    const before = fixture();
    const move = {
      mode: "move" as const,
      from: "payments_api",
      to: "payments_api",
      source: EXPLORE_KEY,
      target: LAUNCH_KEY,
    };
    const { after, result } = await carried(before, move);

    expect(result.target.own).toBe(`include = ["mcp/*.toml"]

[[policy.annotator]]
name = "payments_api.refund-limit"
builtin = "archestra"

# In Explore, refunds pass the limit check.
[[policy.tool]]
name = "payments_api__refund_payment"
annotator = "payments_api.refund-limit"

[policy.deployment]
confined_results = ["payments_api__refund_payment"]

[aliases.mcp]
payments = ["payments", "payments_api"]
`);
    expect(result.target.file).toBe(EXPLORE_PAYMENTS);
    expect(result.source).toEqual({
      own: `include = ["mcp/*.toml"]\n`,
      file: null,
    });
    expectFollows(before, after, move);
  });

  test("a rule the target's file holds under the same key already is not written twice; the source's others go after the file's own", async () => {
    const launchFile = `[policy]
version = 2

# Launch reads voids only from trusted callers already.
[[policy.tool]]
name = "payments_api__void_payment"
requires = { trust = "trusted" }
`;
    const { result } = await carried(
      fixture({
        launch: `include = ["mcp/*.toml"]\n`,
        launchFiles: { payments_api: launchFile },
      }),
      {
        mode: "clone",
        from: "payments_api",
        to: "payments_api",
        source: EXPLORE_KEY,
        target: LAUNCH_KEY,
      },
    );
    expect(result.target.file).toBe(`${launchFile}
[[policy.tool]]
name = "payments_api__*"
delta = { audience = ["internal"] }
`);
  });

  test("an annotator the target's policy declares another way under the same name refuses the carry-over", async () => {
    const before = fixture({
      launch: `[[policy.annotator]]
name = "payments_api.refund-limit"
builtin = "github"
`,
    });
    const launch = before.environments[1] as Environment;
    expect(
      await carriedFolderTexts({
        rootOwn: ROOT,
        sourceOwn: EXPLORE,
        sourceFile: EXPLORE_PAYMENTS,
        targetOwn: launch.level,
        targetFile: null,
        from: "payments_api",
        to: "payments_api",
        mode: "clone",
        servers: FOLDER,
      }),
    ).toEqual({ conflict: "payments_api.refund-limit" });
  });

  test("the commit trailer names the carry-over and both environments, and only one a change of a server could make reads back", () => {
    const carry = {
      mode: "clone" as const,
      from: "payments_api",
      to: "payments_api",
      source: EXPLORE_KEY,
      target: "default",
    };
    const message = withFolderCarryOver(
      "Guardrails for payments_api\n\nRequested-by: pat@example.com",
      carry,
    );
    expect(message).toBe(
      "Guardrails for payments_api\n\nRequested-by: pat@example.com\nCarries-environment-guardrails: clone payments_api payments_api explore default",
    );
    expect(folderCarryOverOf(message)).toEqual(carry);
    // A move says which rules stand where the environment it goes to held
    // some under the server's name.
    const held = {
      mode: "move" as const,
      from: "payments_api",
      to: "payments_api",
      source: EXPLORE_KEY,
      target: "default",
      held: "replace" as const,
    };
    const heldMessage = withFolderCarryOver(
      "Guardrails for payments_api",
      held,
    );
    expect(heldMessage).toBe(
      "Guardrails for payments_api\n\nCarries-environment-guardrails: move payments_api payments_api explore default replace",
    );
    expect(folderCarryOverOf(heldMessage)).toEqual(held);
    // A rename stays in one environment; a move keeps the prefix; only a
    // move says which rules stand.
    for (const line of [
      "rename payments_api billing explore launch",
      "move payments_api billing explore launch",
      "move payments_api payments_api explore explore",
      "clone payments_api payments_api explore explore",
      "clone payments_api payments_api explore launch keep",
      "move payments_api payments_api explore launch both",
    ])
      expect(
        folderCarryOverOf(`Title\n\nCarries-environment-guardrails: ${line}`),
      ).toBeNull();
  });

  test("by path, a target environment without a folder gets one with its manifest, its stored policy and the carried rules; a move takes the source's file out of its folder", async () => {
    const repository = new Map([
      ["appa.toml", ROOT],
      ["mcp/payments_api.toml", ROOT_PAYMENTS],
      ["environments/explore/mcp/payments_api.toml", EXPLORE_PAYMENTS],
    ]);
    const stored = `[[policy.tool]]
name = "github_work__read_file"
delta = {}
`;
    const common = {
      rootCarry: null,
      organizationId: ORGANIZATION,
      rootName: "appa.toml",
      servers: FOLDER,
      listings: [
        {
          folder: "environments/explore",
          manifest: environmentManifestText({
            key: EXPLORE_KEY,
            name: "Explore",
            organizationId: ORGANIZATION,
          }),
          policy: EXPLORE,
        },
      ],
      read: async (paths: readonly string[]) =>
        new Map(
          paths.flatMap((path) => {
            const text = repository.get(path);
            return text === undefined ? [] : [[path, text] as const];
          }),
        ),
      environment: async (key: string) =>
        key === EXPLORE_KEY
          ? { name: "Explore", level: "" }
          : { name: "Launch", level: stored },
    };

    const clone = await carriedFolderFiles({
      ...common,
      carry: {
        mode: "clone",
        from: "payments_api",
        to: "payments_api",
        source: EXPLORE_KEY,
        target: LAUNCH_KEY,
      },
    });
    if (!("files" in clone)) throw new Error("The clone was refused");
    expect([...clone.files.keys()]).toEqual([
      "environments/launch/environment.toml",
      "environments/launch/appa.toml",
      "environments/launch/mcp/payments_api.toml",
    ]);
    expect(clone.files.get("environments/launch/environment.toml")).toBe(
      environmentManifestText({
        key: LAUNCH_KEY,
        name: "Launch",
        organizationId: ORGANIZATION,
      }),
    );
    const launch = clone.files.get("environments/launch/appa.toml") ?? "";
    expect(toolEntries(launch).map((rule) => rule.name)).toEqual([
      "github_work__read_file",
      "payments_api__refund_payment",
      "payments_api__export",
    ]);
    expect(launch).toContain(`include = ["mcp/*.toml"]`);
    expect(clone.files.get("environments/launch/mcp/payments_api.toml")).toBe(
      EXPLORE_PAYMENTS,
    );
    expect(clone.folders).toEqual({
      source: "environments/explore",
      target: "environments/launch",
      created: ["environments/launch"],
    });

    const move = await carriedFolderFiles({
      ...common,
      carry: {
        mode: "move",
        from: "payments_api",
        to: "payments_api",
        source: EXPLORE_KEY,
        target: LAUNCH_KEY,
      },
    });
    if (!("files" in move)) throw new Error("The move was refused");
    expect(move.files.get("environments/explore/appa.toml")).toBe(
      `include = ["mcp/*.toml"]\n`,
    );
    expect(move.files.get("environments/explore/mcp/payments_api.toml")).toBe(
      null,
    );
    expect(move.files.get("environments/launch/mcp/payments_api.toml")).toBe(
      EXPLORE_PAYMENTS,
    );
  });

  test("the built-in environment has no folder: a server that leaves it, is cloned out of it or is renamed in it writes in no folder for it, and a clone's rules are never written into the root, which every environment follows", async () => {
    const repository = new Map([
      ["appa.toml", ROOT],
      ["mcp/payments_api.toml", ROOT_PAYMENTS],
      ["environments/explore/mcp/payments_api.toml", EXPLORE_PAYMENTS],
    ]);
    const common = {
      rootCarry: null,
      organizationId: ORGANIZATION,
      rootName: "appa.toml",
      servers: FOLDER,
      listings: [
        {
          folder: "environments/explore",
          manifest: environmentManifestText({
            key: EXPLORE_KEY,
            name: "Explore",
            organizationId: ORGANIZATION,
          }),
          policy: EXPLORE,
        },
      ],
      read: async (paths: readonly string[]) =>
        new Map(
          paths.flatMap((path) => {
            const text = repository.get(path);
            return text === undefined ? [] : [[path, text] as const];
          }),
        ),
      environment: async (key: string) => ({
        name: key === EXPLORE_KEY ? "Explore" : "Default",
        level: "",
      }),
    };
    const plan = (
      carry: Parameters<typeof carriedFolderFiles>[0]["carry"],
      rootCarry: Parameters<typeof carriedFolderFiles>[0]["rootCarry"] = null,
    ) => carriedFolderFiles({ ...common, carry, rootCarry });

    // Out of the built-in environment, the root's rules and file reach the
    // server by its name where it is now: nothing is written, and the
    // built-in environment gets no folder and no manifest.
    for (const mode of ["move", "clone"] as const) {
      const left = await plan({
        mode,
        from: "github_work",
        to: "github_work",
        source: "default",
        target: EXPLORE_KEY,
      });
      if (!("files" in left)) throw new Error(`The ${mode} was refused`);
      expect([...left.files.keys()]).toEqual([]);
      expect(left.folders.created).toEqual([]);
    }
    // Renamed there, its rules are the root's own carry-over's to rewrite.
    const renamed = await plan(
      {
        mode: "rename",
        from: "payments_api",
        to: "billing",
        source: "default",
        target: "default",
      },
      { mode: "move", from: "payments_api", to: "billing" },
    );
    if (!("files" in renamed)) throw new Error("The rename was refused");
    expect([...renamed.files.keys()]).toEqual([]);
    expect(renamed.folders.created).toEqual([]);

    // Cloned into it, what Explore's folder holds for the server would
    // become every environment's: refused, for a person to write in the
    // repository.
    expect(
      await plan({
        mode: "clone",
        from: "payments_api",
        to: "payments_api",
        source: EXPLORE_KEY,
        target: "default",
      }),
    ).toEqual({ refusal: "followed" });
    // A server Explore's folder holds nothing for takes nothing along.
    const plain = await plan({
      mode: "move",
      from: "helpdesk",
      to: "helpdesk",
      source: EXPLORE_KEY,
      target: "default",
    });
    if (!("files" in plain)) throw new Error("The move was refused");
    expect([...plain.files.keys()]).toEqual([]);
  });
});

describe("moving a server into an environment that holds rules under its name, or into the built-in one", () => {
  const MAIN = `include = ["mcp/*.toml"]

[policy]
version = 2

# Invoices are read by anyone.
[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}

[[policy.tool]]
name = "payments_api__refund_payment"
requires = { trust = "trusted" }
`;
  const EXPLORE_OWN = `include = ["mcp/*.toml"]

# In Explore, refunds are blocked.
[[policy.tool]]
name = "payments_api__refund_payment"
blocked = true

[[policy.tool]]
name = "crm__delete_contact"
blocked = true
`;
  const EXPLORE_FILE = `[policy]
version = 2

[[policy.tool]]
name = "payments_api__void_payment"
requires = { trust = "trusted" }

[[policy.tool]]
name = "payments_api__export"
delta = { audience = ["internal"] }
`;
  const EXPLORE_CRM = `[policy]
version = 2

[[policy.tool]]
name = "crm__list_contacts"
delta = {}
`;
  const LAUNCH_OWN = `include = ["mcp/*.toml"]

[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["human-approval"] }
`;
  const LAUNCH_FILE = `[policy]
version = 2

[[policy.tool]]
name = "payments_api__export"
blocked = true

[[policy.tool]]
name = "payments_api__capture"
delta = {}
`;
  /** Explore without the payments API's rules, which left with it. */
  const EXPLORE_LEFT = `include = ["mcp/*.toml"]

[[policy.tool]]
name = "crm__delete_contact"
blocked = true
`;
  const repository = new Map([
    ["appa.toml", MAIN],
    ["mcp/payments_api.toml", ROOT_PAYMENTS],
    ["environments/explore/mcp/payments_api.toml", EXPLORE_FILE],
    ["environments/explore/mcp/crm.toml", EXPLORE_CRM],
    ["environments/launch/mcp/payments_api.toml", LAUNCH_FILE],
  ]);
  const listing = (key: string, name: string, policy: string) => ({
    folder: `environments/${key}`,
    manifest: environmentManifestText({
      key,
      name,
      organizationId: ORGANIZATION,
    }),
    policy,
  });
  const plan = (
    carry: Omit<Parameters<typeof carriedFolderFiles>[0]["carry"], "mode">,
  ) =>
    carriedFolderFiles({
      carry: { mode: "move", ...carry },
      rootCarry: null,
      organizationId: ORGANIZATION,
      rootName: "appa.toml",
      servers: FOLDER,
      listings: [
        listing(EXPLORE_KEY, "Explore", EXPLORE_OWN),
        listing(LAUNCH_KEY, "Launch", LAUNCH_OWN),
      ],
      read: async (paths: readonly string[]) =>
        new Map(
          paths.flatMap((path) => {
            const text = repository.get(path);
            return text === undefined ? [] : [[path, text] as const];
          }),
        ),
      environment: async (key: string) => ({ name: key, level: "" }),
    });
  const written = async (
    carry: Omit<Parameters<typeof carriedFolderFiles>[0]["carry"], "mode">,
  ) => {
    const made = await plan(carry);
    if (!("files" in made)) throw new Error("The move was refused");
    return { ...made, files: Object.fromEntries(made.files) };
  };
  const payments = { from: "payments_api", to: "payments_api" };
  const crm = { from: "crm", to: "crm" };

  test("into the built-in environment, a server the policy holds nothing for takes its rules into the policy and the policy's file for it, and out of the folder it left", async () => {
    const moved = await written({
      ...crm,
      source: EXPLORE_KEY,
      target: "default",
    });
    expect(moved.held).toBeUndefined();
    expect(moved.folders).toEqual({
      source: "environments/explore",
      target: "",
      created: [],
    });
    expect(moved.files).toEqual({
      "appa.toml": `${MAIN}
[[policy.tool]]
name = "crm__delete_contact"
blocked = true
`,
      "mcp/crm.toml": EXPLORE_CRM,
      "environments/explore/appa.toml": `include = ["mcp/*.toml"]

# In Explore, refunds are blocked.
[[policy.tool]]
name = "payments_api__refund_payment"
blocked = true
`,
      "environments/explore/mcp/crm.toml": null,
    });
  });

  test("where the environment it goes to holds rules under its name, the move waits for which ones stand: in its policy, or in its file alone", async () => {
    for (const target of ["default", LAUNCH_KEY])
      expect(await plan({ ...payments, source: EXPLORE_KEY, target })).toEqual({
        refusal: "held",
        choice: true,
      });
    // The file alone holds them.
    repository.set("environments/launch/mcp/crm.toml", EXPLORE_CRM);
    try {
      expect(
        await plan({ ...crm, source: EXPLORE_KEY, target: LAUNCH_KEY }),
      ).toEqual({ refusal: "held", choice: true });
    } finally {
      repository.delete("environments/launch/mcp/crm.toml");
    }
    // An answer nobody was asked for changes nothing: the move is the plain one.
    const plain = await written({
      ...crm,
      source: EXPLORE_KEY,
      target: LAUNCH_KEY,
      held: "replace",
    });
    expect(plain.held).toBeUndefined();
    expect(plain.files["environments/launch/mcp/crm.toml"]).toBe(EXPLORE_CRM);
  });

  test("keep leaves the policy it goes to as it is, and takes the server's rules out of the one it left", async () => {
    for (const target of ["default", LAUNCH_KEY]) {
      const kept = await written({
        ...payments,
        source: EXPLORE_KEY,
        target,
        held: "keep",
      });
      expect(kept.held).toBe("keep");
      expect(kept.files).toEqual({
        "environments/explore/appa.toml": EXPLORE_LEFT,
        "environments/explore/mcp/payments_api.toml": null,
      });
    }
  });

  test("replace has each rule the server brings stand in for the one held for the same tool, in the policy and in the file, and keeps the rules held for its other tools", async () => {
    const intoMain = await written({
      ...payments,
      source: EXPLORE_KEY,
      target: "default",
      held: "replace",
    });
    expect(intoMain.held).toBe("replace");
    expect(intoMain.files).toEqual({
      // The policy's own refund rule gave way; its invoice rule stays.
      "appa.toml": `include = ["mcp/*.toml"]

[policy]
version = 2

# Invoices are read by anyone.
[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}

# In Explore, refunds are blocked.
[[policy.tool]]
name = "payments_api__refund_payment"
blocked = true
`,
      // The file's void rule gave way, with its comment; its list rule stays.
      "mcp/payments_api.toml": `[policy]
version = 2

[[policy.tool]]
name = "payments_api__list_payments"
delta = {}

[[policy.tool]]
name = "payments_api__void_payment"
requires = { trust = "trusted" }

[[policy.tool]]
name = "payments_api__export"
delta = { audience = ["internal"] }
`,
      "environments/explore/appa.toml": EXPLORE_LEFT,
      "environments/explore/mcp/payments_api.toml": null,
    });

    const intoLaunch = await written({
      ...payments,
      source: EXPLORE_KEY,
      target: LAUNCH_KEY,
      held: "replace",
    });
    expect(intoLaunch.files).toEqual({
      "environments/launch/appa.toml": `include = ["mcp/*.toml"]

# In Explore, refunds are blocked.
[[policy.tool]]
name = "payments_api__refund_payment"
blocked = true
`,
      "environments/launch/mcp/payments_api.toml": `[policy]
version = 2

[[policy.tool]]
name = "payments_api__capture"
delta = {}

[[policy.tool]]
name = "payments_api__void_payment"
requires = { trust = "trusted" }

[[policy.tool]]
name = "payments_api__export"
delta = { audience = ["internal"] }
`,
      "environments/explore/appa.toml": EXPLORE_LEFT,
      "environments/explore/mcp/payments_api.toml": null,
    });
  });

  test("where what it goes to already holds the very rules the server brings, in the policy and in the file, nobody is asked: it stays as it is, whatever answer comes along, and the rules only leave the folder the server left", async () => {
    // The policy holds crm's rule ahead of another server's.
    const main = `${MAIN}
[[policy.tool]]
name = "crm__delete_contact"
blocked = true

[[policy.tool]]
name = "helpdesk__read_ticket"
delta = {}
`;
    repository.set("appa.toml", main);
    repository.set("mcp/crm.toml", EXPLORE_CRM);
    try {
      for (const held of [undefined, "replace", "keep"] as const) {
        const moved = await written({
          ...crm,
          source: EXPLORE_KEY,
          target: "default",
          ...(held ? { held } : {}),
        });
        expect(moved.held).toBe("same");
        expect(moved.files).toEqual({
          "environments/explore/appa.toml": `include = ["mcp/*.toml"]

# In Explore, refunds are blocked.
[[policy.tool]]
name = "payments_api__refund_payment"
blocked = true
`,
          "environments/explore/mcp/crm.toml": null,
        });
      }

      // The file holds another rule for the same tool: that is a choice, and
      // replacing rewrites the file alone. The policy's rule, which is the
      // server's own word for word, stays where it is written.
      repository.set(
        "mcp/crm.toml",
        `[policy]
version = 2

[[policy.tool]]
name = "crm__list_contacts"
requires = { trust = "trusted" }
`,
      );
      expect(
        await plan({ ...crm, source: EXPLORE_KEY, target: "default" }),
      ).toEqual({ refusal: "held", choice: true });
      const replaced = await written({
        ...crm,
        source: EXPLORE_KEY,
        target: "default",
        held: "replace",
      });
      expect(replaced.held).toBe("replace");
      expect(Object.keys(replaced.files).sort()).toEqual([
        "environments/explore/appa.toml",
        "environments/explore/mcp/crm.toml",
        "mcp/crm.toml",
      ]);
      expect(replaced.files["mcp/crm.toml"]).toBe(EXPLORE_CRM);
    } finally {
      repository.set("appa.toml", MAIN);
      repository.delete("mcp/crm.toml");
    }
  });

  test("a name a line of the policy it goes to binds to another server is settled by no choice", async () => {
    const bound = `${LAUNCH_OWN}
[aliases.mcp]
payments_api = ["billing"]
`;
    const made = await carriedFolderFiles({
      carry: {
        mode: "move",
        ...payments,
        source: EXPLORE_KEY,
        target: LAUNCH_KEY,
        held: "replace",
      },
      rootCarry: null,
      organizationId: ORGANIZATION,
      rootName: "appa.toml",
      servers: FOLDER,
      listings: [
        listing(EXPLORE_KEY, "Explore", EXPLORE_OWN),
        listing(LAUNCH_KEY, "Launch", bound),
      ],
      read: async (paths: readonly string[]) =>
        new Map(
          paths.flatMap((path) => {
            const text = repository.get(path);
            return text === undefined ? [] : [[path, text] as const];
          }),
        ),
      environment: async (key: string) => ({ name: key, level: "" }),
    });
    expect(made).toEqual({ refusal: "held", choice: false });
  });
});

// ===

/**
 * The fixture after the carry-over: the root as its own carry-over leaves it
 * when one is given, and the environments' texts as `carriedFolderTexts`
 * writes them, the server where it is now.
 */
async function carried(
  before: Fixture,
  carry: {
    mode: FolderCarryMode;
    from: string;
    to: string;
    source: string;
    target: string;
    rootCarry?: CarryOver;
  },
) {
  const { mode, from, to } = carry;
  const fromPath = `${FOLDER}/${from}.toml`;
  const toPath = `${FOLDER}/${to}.toml`;
  const root = carry.rootCarry
    ? rootCarriedOver({
        root: before.root,
        fromFile: before.files[fromPath],
        toFile: before.files[toPath],
        carry: carry.rootCarry,
        folder: FOLDER,
      })
    : {
        root: before.root,
        fromFile: before.files[fromPath] ?? null,
        toFile: before.files[toPath] ?? null,
      };
  const environment = (key: string) => {
    const found = before.environments.find((entry) => entry.key === key);
    if (!found) throw new Error(`No environment ${key}`);
    return found;
  };
  const source = environment(carry.source);
  const target = environment(carry.target);
  const result = await carriedFolderTexts({
    rootOwn: root.root,
    sourceOwn: source.level,
    sourceFile: source.files.get(from) ?? null,
    targetOwn: target.level,
    targetFile: target.files.get(to) ?? null,
    from,
    to,
    mode,
    servers: FOLDER,
  });
  if (!("target" in result)) throw new Error("The carry-over was refused");
  const files = { ...before.files };
  for (const [path, text] of [
    [fromPath, root.fromFile],
    [toPath, root.toFile],
  ] as const)
    if (text === null) delete files[path];
    else files[path] = text;
  const after: Fixture = {
    root: root.root,
    files,
    environments: before.environments.map((entry) => {
      let { level, servers } = entry;
      const own = new Map(entry.files);
      if (entry.key === carry.source && mode !== "clone") {
        level = result.source?.own ?? level;
        own.delete(from);
        servers = servers.filter((server) => server !== from);
      }
      if (entry.key === carry.target) {
        level = result.target.own;
        if (result.target.file === null) own.delete(to);
        else own.set(to, result.target.file);
        servers = [...servers, to];
      }
      return { ...entry, level, files: own, servers };
    }),
  };
  return { after, result };
}

/**
 * The server is ruled where it is now as it was where it was: the same
 * rules in the same order, the same annotators, the same confinement, under
 * its new prefix, a rule copied from under another name that stood for it
 * under its own. Every other server is ruled as before.
 */
function expectFollows(
  before: Fixture,
  after: Fixture,
  carry: { source: string; from: string; target: string; to: string },
) {
  const then = composed(before);
  const now = composed(after);
  const outcome = (
    policy: ReturnType<typeof composed>,
    fixture: Fixture,
    environment: string,
    server: string,
    tool: string,
  ) =>
    callOutcome({
      view: policy.views.get(environment) as string,
      composed: policy.content,
      // A server composition tells apart is ruled under its identity.
      ruledAs:
        policy.keys.includes(environment) &&
        fixture.environments
          .find((entry) => entry.key === environment)
          ?.servers.includes(server)
          ? `${server}.${environment}`
          : server,
      server,
      tool,
    });
  const under = (ruled: ReturnType<typeof callOutcome>) => {
    const named = {
      ...ruled,
      rules: ruled.rules.map((rule) => {
        const name = String(rule.name);
        const separator = name.lastIndexOf("__");
        return separator < 0
          ? rule
          : { ...rule, name: `server${name.slice(separator)}` };
      }),
    };
    return carry.from === carry.to
      ? named
      : JSON.parse(JSON.stringify(named).replaceAll(carry.to, carry.from));
  };
  for (const tool of TOOLS[carry.from] ?? [])
    expect(
      under(outcome(now, after, carry.target, carry.to, tool)),
      `${carry.to}__${tool} in ${carry.target}`,
    ).toEqual(under(outcome(then, before, carry.source, carry.from, tool)));
  for (const environment of before.environments)
    for (const server of environment.servers) {
      const moved = environment.key === carry.source && server === carry.from;
      const still = after.environments
        .find((entry) => entry.key === environment.key)
        ?.servers.includes(server);
      if (moved || !still) continue;
      for (const tool of TOOLS[server] ?? [])
        expect(
          outcome(now, after, environment.key, server, tool),
          `${server}__${tool} in ${environment.key}`,
        ).toEqual(outcome(then, before, environment.key, server, tool));
    }
}

/** The composed policy, every file folded in, and each environment's view of it. */
function composed(fixture: Fixture): {
  content: string;
  keys: string[];
  views: Map<string, string>;
} {
  const rootAliases = serverAliases(fixture.root);
  const everyServer = fixture.environments.flatMap(
    (environment) => environment.servers,
  );
  const root = expandRepositoryIncludes({
    content: fixture.root,
    files: new Map(Object.entries(fixture.files)),
    serverTools: toolsReached({
      namespaces: Object.keys(fixture.files).flatMap(
        (path) => serverRulesNamespace(FOLDER, path) ?? [],
      ),
      aliases: rootAliases,
      servers: everyServer,
    }),
    serverRulesFolder: FOLDER,
  });
  expect(root.errors).toEqual([]);
  const levels = fixture.environments.map((environment) => {
    const folded = expandRepositoryIncludes({
      content: environment.level,
      files: new Map(
        [...environment.files].map(([prefix, text]) => [
          `${FOLDER}/${prefix}.toml`,
          text,
        ]),
      ),
      serverTools: toolsReached({
        namespaces: [...environment.files.keys()],
        aliases: new Map([...rootAliases, ...serverAliases(environment.level)]),
        servers: environment.servers,
      }),
      serverRulesFolder: FOLDER,
    });
    expect(folded.errors, environment.key).toEqual([]);
    return {
      key: environment.key,
      content: folded.content,
      written: environment.level,
      servers: environment.servers,
    };
  });
  const lowered = lowerEnvironmentLevels({
    root: root.content,
    written: fixture.root,
    levels,
  });
  return {
    content: lowered.content,
    keys: lowered.keys,
    views: new Map(
      fixture.environments.map((environment) => [
        environment.key,
        environmentView({
          composed: lowered.content,
          key: environment.key,
          keys: lowered.keys,
        }),
      ]),
    ),
  };
}

/** Each namespace's tools among these servers', named under it, as the fold writes catch-alls out. */
function toolsReached(params: {
  namespaces: readonly string[];
  aliases: ReadonlyMap<string, readonly string[]>;
  servers: readonly string[];
}): Map<string, string[]> {
  return new Map(
    params.namespaces.map((namespace) => [
      namespace,
      [
        ...new Set(
          (params.aliases.get(namespace) ?? [namespace])
            .filter((server) => params.servers.includes(server))
            .flatMap((server) =>
              (TOOLS[server] ?? []).map((tool) => `${namespace}__${tool}`),
            ),
        ),
      ],
    ]),
  );
}
