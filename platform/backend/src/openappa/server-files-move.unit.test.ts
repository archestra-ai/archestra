import { describe, expect, test } from "vitest";
import { callOutcome } from "@/test/openappa-rulings";
import { serverAliases } from "./environment-identities";
import { environmentView, lowerEnvironmentLevels } from "./environment-levels";
import { expandRepositoryIncludes, serverRulesNamespace } from "./policy-text";
import {
  type FilesMoveEnvironment,
  plannedServerFilesMove,
  type ServerFilesMove,
} from "./server-files-move";

/**
 * The policy, which is the built-in environment's, folds in every file of
 * `mcp/`; the payments API's file has an annotator, a catch-all and a
 * confined result.
 */
const ROOT = `include = ["policies/shared.toml", "mcp/*.toml"]

[policy]
version = 2

[[policy.tool]]
name = "*"
delta = {}
`;

/** A file every server's calls pass, read before the servers' files. */
const SHARED = `[policy]
version = 2

[[policy.tool]]
name = "github_work__create_issue"
requires = { trust = "trusted" }
`;

const PAYMENTS = `[policy]
version = 2

[[policy.annotator]]
name = "payments_api.refund-check"
builtin = "archestra"

# Invoices are read by anyone.
[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}

[[policy.tool]]
name = "payments_api__refund_payment"
annotator = "payments_api.refund-check"

[[policy.tool]]
name = "payments_api__*"
requires = { trust = "trusted" }

[policy.deployment]
confined_results = ["payments_api__get_invoice"]
`;

const LEDGER = `[policy]
version = 2

[[policy.tool]]
name = "ledger__export"
requires = { trust = "trusted" }
`;

const LAUNCH = "launch";
const EXPLORE = "explore";
const INCLUDED = `include = ["mcp/*.toml"]\n`;

/** The calls the invariant checks, by server. */
const TOOLS: Record<string, string[]> = {
  payments_api: ["get_invoice", "refund_payment", "void_payment"],
  github_work: ["create_issue", "read_file"],
  ledger: ["export", "import"],
  "payments_api.v2": ["export"],
};

type Fixture = {
  root: string;
  /** The files the root folds in, by path. */
  files: Record<string, string>;
  environments: FilesMoveEnvironment[];
  /** The built-in environment's servers: the root is its folder. */
  defaultServers: string[];
};

/**
 * The payments API in Launch and Explore, the ledger in the built-in
 * environment unless `defaultServers` says otherwise; each environment's own
 * policy, files and further servers as given.
 */
function fixture(
  params: {
    root?: string;
    files?: Record<string, string>;
    levels?: Partial<Record<string, string>>;
    own?: Partial<Record<string, Record<string, string>>>;
    servers?: Partial<Record<string, string[]>>;
    defaultServers?: string[];
  } = {},
): Fixture {
  const environment = (key: string, servers: string[]) => ({
    key,
    level: params.levels?.[key] ?? "",
    files: new Map(Object.entries(params.own?.[key] ?? {})),
    servers: [...servers, ...(params.servers?.[key] ?? [])],
  });
  return {
    root: params.root ?? ROOT,
    files: params.files ?? {
      "policies/shared.toml": SHARED,
      "mcp/payments_api.toml": PAYMENTS,
      "mcp/ledger.toml": LEDGER,
    },
    environments: [
      environment(EXPLORE, ["payments_api", "github_work"]),
      environment(LAUNCH, ["payments_api", "github_work"]),
    ],
    defaultServers: params.defaultServers ?? ["ledger"],
  };
}

describe("moving the root's server files into the environments' folders", () => {
  test("each server's file goes whole, annotator, catch-all and confined result along, to every environment with that server, whose policy gets the folder's include; the files leave the root, and a file that is no server's or the built-in environment's server's stays", async () => {
    const before = fixture();
    const move = await planned(before, { everything: true });

    expect(move.files).toEqual(
      new Map([
        [EXPLORE, new Map([["payments_api", PAYMENTS]])],
        [LAUNCH, new Map([["payments_api", PAYMENTS]])],
      ]),
    );
    expect(move.levels).toEqual(
      new Map([
        [EXPLORE, INCLUDED],
        [LAUNCH, INCLUDED],
      ]),
    );
    expect(move.removed).toEqual(["mcp/payments_api.toml"]);
    expect(move.moves).toEqual([
      {
        path: "mcp/payments_api.toml",
        copiedTo: [EXPLORE, LAUNCH],
        kept: [],
      },
    ]);
    expectSameOutcomes(before, move);
  });

  test("into a folder with a file for the server, the rules of keys it lacks go after its own, and a folder whose file holds every key takes nothing; the root's file still leaves", async () => {
    const launchOwn = `[policy]
version = 2

# In Launch, refunds wait for a person.
[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["human-approval"] }
`;
    const before = fixture({
      levels: { [LAUNCH]: INCLUDED },
      own: { [LAUNCH]: { payments_api: launchOwn } },
    });
    const move = await planned(before);

    expect(move.files.get(LAUNCH)?.get("payments_api")).toBe(`${launchOwn}
# Invoices are read by anyone.
[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}

[[policy.tool]]
name = "payments_api__*"
requires = { trust = "trusted" }

[policy.deployment]
confined_results = ["payments_api__get_invoice"]
`);
    expect(move.files.get(EXPLORE)?.get("payments_api")).toBe(PAYMENTS);
    expect([...move.levels.keys()]).toEqual([EXPLORE]);
    expect(move.removed).toEqual(["mcp/payments_api.toml"]);
    expect(move.moves).toEqual([
      {
        path: "mcp/payments_api.toml",
        copiedTo: [EXPLORE, LAUNCH],
        kept: [],
      },
    ]);
    expectSameOutcomes(before, move);
  });

  test("a move of one server or one environment copies into that folder alone, and the root's file stays for the environments that still follow it", async () => {
    const before = fixture();
    for (const scope of [
      [{ key: LAUNCH, prefix: "payments_api" }],
      [
        { key: LAUNCH, prefix: "payments_api" },
        { key: LAUNCH, prefix: "github_work" },
      ],
    ]) {
      const move = await planned(before, { scope });
      expect(move.files).toEqual(
        new Map([[LAUNCH, new Map([["payments_api", PAYMENTS]])]]),
      );
      expect(move.levels).toEqual(new Map([[LAUNCH, INCLUDED]]));
      expect(move.removed).toEqual([]);
      // The ledger is the built-in environment's: nothing is said about its file.
      expect(move.moves).toEqual([
        {
          path: "mcp/payments_api.toml",
          copiedTo: [LAUNCH],
          kept: [{ kind: "followed", environments: [EXPLORE] }],
        },
      ]);
      expectSameOutcomes(before, move);
    }
  });

  test("a move into one folder leaves the root's file for another environment whose own file rules a call another way, and takes it once that one holds the same rules", async () => {
    // Launch's file holds every key of the root's, refunds its own way.
    const launchOwn = PAYMENTS.replace(
      'annotator = "payments_api.refund-check"',
      'requires = { attention = ["human-approval"] }',
    );
    const scope = [{ key: EXPLORE, prefix: "payments_api" }];
    const differing = fixture({
      levels: { [LAUNCH]: INCLUDED },
      own: { [LAUNCH]: { payments_api: launchOwn } },
    });
    const kept = await planned(differing, { scope });
    expect(kept.files).toEqual(
      new Map([[EXPLORE, new Map([["payments_api", PAYMENTS]])]]),
    );
    expect(kept.removed).toEqual([]);
    expect(kept.moves).toEqual([
      {
        path: "mcp/payments_api.toml",
        copiedTo: [EXPLORE],
        kept: [{ kind: "uncovered", environments: [LAUNCH], covered: [] }],
      },
    ]);
    expectSameOutcomes(differing, kept);

    // A move of every server's files takes it from Launch, left out of it.
    const everything = await planned(differing, { scope, everything: true });
    expect(moveOf(everything, "mcp/payments_api.toml")).toEqual({
      path: "mcp/payments_api.toml",
      copiedTo: [EXPLORE],
      kept: [],
    });
    expect(everything.removed).toContain("mcp/payments_api.toml");

    // Launch holds the file as an earlier move left it: the last move takes it.
    const same = fixture({
      levels: { [LAUNCH]: INCLUDED },
      own: { [LAUNCH]: { payments_api: PAYMENTS } },
    });
    const taken = await planned(same, { scope });
    expect(taken.removed).toEqual(["mcp/payments_api.toml"]);
    expect(taken.moves).toEqual([
      { path: "mcp/payments_api.toml", copiedTo: [EXPLORE], kept: [] },
    ]);
    expectSameOutcomes(same, taken);
  });

  test("a copy that would be read before a rule that could rule the same calls stays out: a file of the environment's named after it, its own file's catch-all, a root file read before it", async () => {
    // Explore's file for refunds, which stand for the payments API there.
    const afterIt = fixture({
      levels: {
        [EXPLORE]: `${INCLUDED}
[aliases.mcp]
refunds = ["payments_api"]
`,
      },
      own: {
        [EXPLORE]: {
          refunds: `[policy]
version = 2

[[policy.tool]]
name = "refunds__refund_payment"
requires = { attention = ["blocked"] }
`,
        },
      },
    });
    const one = await planned(afterIt);
    expect(moveOf(one, "mcp/payments_api.toml")).toEqual({
      path: "mcp/payments_api.toml",
      copiedTo: [LAUNCH],
      kept: [
        {
          kind: "order",
          environment: EXPLORE,
          server: "payments_api",
          tool: "refund_payment",
          after: "refunds__refund_payment",
          file: { environment: EXPLORE, path: "mcp/refunds.toml" },
        },
      ],
    });
    expect(one.removed).toEqual([]);
    expectSameOutcomes(afterIt, one);

    // In Launch the same file, after a rule of Launch's own policy for
    // refunds: the copy's rule of that key is never read there, so it
    // overtakes nothing. Without the catch-all, the rest rules other tools.
    const refunds = (afterIt.environments[0] as FilesMoveEnvironment).files;
    const ownFirst = fixture({
      files: {
        ...afterIt.files,
        "mcp/payments_api.toml": PAYMENTS.replace(
          '[[policy.tool]]\nname = "payments_api__*"\nrequires = { trust = "trusted" }\n\n',
          "",
        ),
      },
      levels: {
        [LAUNCH]: `${INCLUDED}
[aliases.mcp]
refunds = ["payments_api"]

[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["human-approval"] }
`,
      },
      own: { [LAUNCH]: Object.fromEntries(refunds) },
    });
    const behind = await planned(ownFirst);
    expect(moveOf(behind, "mcp/payments_api.toml")).toMatchObject({
      copiedTo: [EXPLORE, LAUNCH],
      kept: [],
    });
    expectSameOutcomes(ownFirst, behind);

    // Launch's file for the payments API rules every tool of it.
    const catchAll = fixture({
      levels: { [LAUNCH]: INCLUDED },
      own: {
        [LAUNCH]: {
          payments_api: `[policy]
version = 2

[[policy.tool]]
name = "payments_api__*"
requires = { attention = ["blocked"] }
`,
        },
      },
    });
    const two = await planned(catchAll);
    expect(moveOf(two, "mcp/payments_api.toml").kept).toEqual([
      {
        kind: "order",
        environment: LAUNCH,
        server: "payments_api",
        tool: "get_invoice",
        after: "payments_api__*",
        file: { environment: LAUNCH, path: "mcp/payments_api.toml" },
      },
    ]);
    expect(two.files.get(LAUNCH)).toBeUndefined();
    expectSameOutcomes(catchAll, two);

    // The root's file for pay, which its [aliases.mcp] binds to the payments
    // API, is read first; it stays, and is copied nowhere.
    const rootFirst = fixture({
      root: `${ROOT}
[aliases.mcp]
pay = ["payments_api"]
`,
      files: {
        "policies/shared.toml": SHARED,
        "mcp/pay.toml": `[policy]
version = 2

[[policy.tool]]
name = "pay__refund_payment"
requires = { attention = ["human-approval"] }
`,
        "mcp/payments_api.toml": PAYMENTS,
      },
    });
    const three = await planned(rootFirst, { everything: true });
    expect(three.moves).toEqual([
      {
        path: "mcp/pay.toml",
        copiedTo: [],
        kept: [{ kind: "aliased", targets: ["payments_api"] }],
      },
      {
        path: "mcp/payments_api.toml",
        copiedTo: [],
        kept: [EXPLORE, LAUNCH].map((environment) => ({
          kind: "order",
          environment,
          server: "payments_api",
          tool: "refund_payment",
          after: "pay__refund_payment",
          file: { environment: null, path: "mcp/pay.toml" },
        })),
      },
    ]);
    expect(three.files.size).toBe(0);
    expect(three.removed).toEqual([]);
    expectSameOutcomes(rootFirst, three);
  });

  test("an annotator declared another way keeps the copy out: in the environment's file or its policy, or in the policy itself; and the file stays while a rule elsewhere routes calls to its annotator", async () => {
    const other = `[[policy.annotator]]
name = "payments_api.refund-check"
builtin = "other"
`;
    // Explore's file for the payments API declares it its own way.
    const inFile = fixture({
      levels: { [EXPLORE]: INCLUDED },
      own: {
        [EXPLORE]: {
          payments_api: `[policy]
version = 2

${other}
[[policy.tool]]
name = "payments_api__void_payment"
annotator = "payments_api.refund-check"
`,
        },
      },
    });
    const one = await planned(inFile);
    expect(moveOf(one, "mcp/payments_api.toml")).toEqual({
      path: "mcp/payments_api.toml",
      copiedTo: [LAUNCH],
      kept: [
        {
          kind: "annotator",
          annotator: "payments_api.refund-check",
          environment: EXPLORE,
          file: { environment: EXPLORE, path: "mcp/payments_api.toml" },
          routed: false,
        },
      ],
    });
    expectSameOutcomes(inFile, one);

    // Explore's own policy declares it.
    const inLevel = fixture({ levels: { [EXPLORE]: other } });
    const two = await planned(inLevel);
    expect(moveOf(two, "mcp/payments_api.toml").kept).toEqual([
      {
        kind: "annotator",
        annotator: "payments_api.refund-check",
        environment: EXPLORE,
        file: null,
        routed: false,
      },
    ]);
    expectSameOutcomes(inLevel, two);

    // The root policy declares it, and its declaration is the one in force.
    const inRoot = fixture({ root: `${ROOT}\n${other}` });
    const three = await planned(inRoot);
    expect(moveOf(three, "mcp/payments_api.toml")).toEqual({
      path: "mcp/payments_api.toml",
      copiedTo: [],
      kept: [
        {
          kind: "annotator",
          annotator: "payments_api.refund-check",
          environment: null,
          file: null,
          routed: false,
        },
      ],
    });
    expectSameOutcomes(inRoot, three);

    // The policy's own rule for the ledger routes calls to it.
    const routed = fixture({
      root: `${ROOT}
[[policy.tool]]
name = "ledger__import"
annotator = "payments_api.refund-check"
`,
    });
    const four = await planned(routed);
    expect(moveOf(four, "mcp/payments_api.toml")).toEqual({
      path: "mcp/payments_api.toml",
      copiedTo: [EXPLORE, LAUNCH],
      kept: [
        {
          kind: "annotator",
          annotator: "payments_api.refund-check",
          environment: null,
          file: null,
          routed: true,
        },
      ],
    });
    expect(four.removed).toEqual([]);
    expectSameOutcomes(routed, four);
  });

  test("a folder that cannot take a copy refuses it, a server only the root can rule keeps its file there, and a file that reaches no server is told about only when every server's rules move; the built-in servers' and the built-in environment's never", async () => {
    const before = fixture({
      files: {
        ...fixture().files,
        "mcp/payments_api.v2.toml": `[policy]
version = 2

[[policy.tool]]
name = "payments_api.v2__export"
delta = {}
`,
        "mcp/billing.toml": `[policy]
version = 2

[[policy.tool]]
name = "billing__charge"
delta = {}
`,
        "mcp/archestra.toml": `[policy]
version = 2

[[policy.tool]]
name = "archestra__run_command"
requires = { trust = "trusted" }
`,
      },
      // Launch's policy reads one file of its folder by name, and not the
      // one for the payments API.
      levels: { [LAUNCH]: `include = ["mcp/github_work.toml"]\n` },
      own: {
        [LAUNCH]: {
          github_work: `[policy]
version = 2

[[policy.tool]]
name = "github_work__read_file"
delta = {}
`,
          payments_api: `[policy]
version = 2

[[policy.tool]]
name = "payments_api__void_payment"
requires = { attention = ["blocked"] }
`,
        },
      },
    });
    before.environments[0] = {
      ...(before.environments[0] as FilesMoveEnvironment),
      untold: ["payments_api.v2"],
    };
    const move = await planned(before, { everything: true });

    expect(moveOf(move, "mcp/payments_api.toml")).toEqual({
      path: "mcp/payments_api.toml",
      copiedTo: [EXPLORE],
      kept: [
        {
          kind: "refused",
          environment: LAUNCH,
          errors: [
            "Including mcp/*.toml in its policy would also read mcp/payments_api.toml, which it does not read now.",
          ],
        },
      ],
    });
    expect(moveOf(move, "mcp/payments_api.v2.toml")).toEqual({
      path: "mcp/payments_api.v2.toml",
      copiedTo: [],
      kept: [
        {
          kind: "refused",
          environment: EXPLORE,
          errors: [
            expect.stringContaining('"payments_api.v2" is not a server name'),
          ],
        },
        {
          kind: "refused",
          environment: LAUNCH,
          errors: [
            "Including mcp/*.toml in its policy would also read mcp/payments_api.toml, which it does not read now.",
          ],
        },
        { kind: "untold", servers: ["payments_api.v2"] },
      ],
    });
    expect(moveOf(move, "mcp/billing.toml").kept).toEqual([
      { kind: "unreached" },
    ]);
    for (const path of ["mcp/archestra.toml", "mcp/ledger.toml"])
      expect(move.moves.map((entry) => entry.path)).not.toContain(path);
    expect(move.removed).toEqual([]);
    expect(move.levels.has(LAUNCH)).toBe(false);
    expectSameOutcomes(before, move);

    // Only when every server's rules move is the file for billing told about.
    const scoped = await planned(before);
    expect(scoped.moves.map(({ path }) => path)).toEqual([
      "mcp/payments_api.toml",
      "mcp/payments_api.v2.toml",
    ]);
  });

  test("a client's own tool LLM proxy traffic has shown keeps the file that rules it, copied or not; a client tool the file has no rule for does not", async () => {
    const files = {
      "policies/shared.toml": SHARED,
      "mcp/payments_api.toml": `${PAYMENTS}
[[policy.tool]]
name = "payments_api__export_csv"
requires = { trust = "trusted" }
`,
    };
    const before = fixture({ files });
    const shown = await planned(before, {
      clientTools: new Set(["payments_api__export_csv", "workbench__read"]),
    });
    expect(shown.moves).toEqual([
      {
        path: "mcp/payments_api.toml",
        copiedTo: [EXPLORE, LAUNCH],
        kept: [{ kind: "client_tool", tools: ["payments_api__export_csv"] }],
      },
    ]);
    expect(shown.removed).toEqual([]);
    expectSameOutcomes(before, shown);

    const other = await planned(before, {
      clientTools: new Set(["payments_api__void_refund"]),
    });
    expect(other.removed).toEqual(["mcp/payments_api.toml"]);
  });
});

describe("the built-in environment's servers, whose folder the root is", () => {
  const files = { "policies/shared.toml": SHARED, "mcp/ledger.toml": LEDGER };

  test("a file for a server only the built-in environment holds is in its place: nothing moves and nothing is said about it", async () => {
    const before = fixture({ files });
    for (const everything of [true, false])
      expect(await planned(before, { everything })).toEqual({
        files: new Map(),
        levels: new Map(),
        removed: [],
        moves: [],
        carried: [],
      });
    // With no other environment at all, the same.
    expect(
      await planned({ ...before, environments: [] }, { everything: true }),
    ).toEqual({
      files: new Map(),
      levels: new Map(),
      removed: [],
      moves: [],
      carried: [],
    });
  });

  test("a file for a server the built-in environment and another both hold is the built-in environment's server's own: the move nobody asked for leaves it alone, and a move someone asked for, of every server or of the other's alone, copies it and leaves it in the root", async () => {
    const before = fixture({ files, servers: { [LAUNCH]: ["ledger"] } });
    // Nobody asked for Launch's server: its file stays the one beside the
    // policy, which Launch follows, and nothing is written or said.
    expect(await planned(before, { everything: true, unasked: true })).toEqual({
      files: new Map(),
      levels: new Map(),
      removed: [],
      moves: [],
      carried: [],
    });

    // Asked for Launch's server, its rules are copied and the file stays.
    const move = await planned(before, {
      scope: [{ key: LAUNCH, prefix: "ledger" }],
    });
    // Asked for every server, the same.
    expect(await planned(before, { everything: true })).toEqual(move);
    expect(move).toEqual({
      files: new Map([[LAUNCH, new Map([["ledger", LEDGER]])]]),
      levels: new Map([[LAUNCH, INCLUDED]]),
      removed: [],
      moves: [
        {
          path: "mcp/ledger.toml",
          copiedTo: [LAUNCH],
          kept: [{ kind: "default", servers: ["ledger"] }],
        },
      ],
      carried: [{ key: LAUNCH, prefix: "ledger" }],
    });
    expectSameOutcomes(before, move);
  });

  test("a file for a server only other environments hold is copied into each folder and leaves the root", async () => {
    const before = fixture({
      files,
      servers: { [LAUNCH]: ["ledger"] },
      defaultServers: [],
    });
    const move = await planned(before, { everything: true });
    expect(move).toEqual({
      files: new Map([[LAUNCH, new Map([["ledger", LEDGER]])]]),
      levels: new Map([[LAUNCH, INCLUDED]]),
      removed: ["mcp/ledger.toml"],
      moves: [{ path: "mcp/ledger.toml", copiedTo: [LAUNCH], kept: [] }],
      carried: [{ key: LAUNCH, prefix: "ledger" }],
    });
    expectSameOutcomes(before, move);
  });
});

// ===

const FOLDER = "mcp";

const everyServer = (list: readonly FilesMoveEnvironment[]) =>
  list.flatMap((environment) =>
    environment.servers.map((prefix) => ({ key: environment.key, prefix })),
  );

async function planned(
  fixture: Fixture,
  options: {
    scope?: Array<{ key: string; prefix: string }>;
    everything?: boolean;
    unasked?: boolean;
    clientTools?: ReadonlySet<string>;
  } = {},
): Promise<ServerFilesMove> {
  const files = new Map(Object.entries(fixture.files));
  const folded = expandRepositoryIncludes({
    content: fixture.root,
    files,
    serverTools: rootTools(fixture),
    serverRulesFolder: FOLDER,
  });
  expect(folded.errors).toEqual([]);
  const move = await plannedServerFilesMove({
    root: fixture.root,
    rootFiles: folded.paths.map((path) => ({
      path,
      namespace: serverRulesNamespace(FOLDER, path),
      text: files.get(path) as string,
    })),
    folder: FOLDER,
    environments: fixture.environments,
    defaultServers: fixture.defaultServers,
    scope: options.scope ?? everyServer(fixture.environments),
    everything: options.everything,
    unasked: options.unasked,
    shared: ["archestra"],
    clientTools: options.clientTools,
  });
  if (move === null) throw new Error("The move was refused");
  return move;
}

function moveOf(move: ServerFilesMove, path: string) {
  const found = move.moves.find((entry) => entry.path === path);
  if (!found) throw new Error(`${path} is not among the move's files`);
  return found;
}

/**
 * The move rules every call the same way: in each environment, the built-in
 * one too, the composed policy as it follows it gives each tool of each of
 * its servers the same rules in the same order, the same annotators, and the
 * same confinement, before and after.
 */
function expectSameOutcomes(before: Fixture, move: ServerFilesMove) {
  const after: Fixture = {
    ...before,
    root: before.root,
    files: Object.fromEntries(
      Object.entries(before.files).filter(
        ([path]) => !move.removed.includes(path),
      ),
    ),
    environments: before.environments.map((environment) => ({
      ...environment,
      level: move.levels.get(environment.key) ?? environment.level,
      files: new Map([
        ...environment.files,
        ...(move.files.get(environment.key) ?? []),
      ]),
    })),
  };
  const then = composed(before);
  const now = composed(after);
  const outcome = (
    policy: ReturnType<typeof composed>,
    environment: Pick<FilesMoveEnvironment, "key" | "servers">,
    server: string,
    tool: string,
  ) =>
    callOutcome({
      view: policy.views.get(environment.key) as string,
      composed: policy.content,
      // A server composition tells apart is ruled under its identity.
      ruledAs:
        policy.keys.includes(environment.key) &&
        environment.servers.includes(server)
          ? `${server}.${environment.key}`
          : server,
      server,
      tool,
    });
  const builtIn: Pick<FilesMoveEnvironment, "key" | "servers" | "untold"> = {
    key: "default",
    servers: before.defaultServers,
  };
  for (const environment of [builtIn, ...before.environments])
    for (const server of [
      ...environment.servers,
      ...(environment.untold ?? []),
    ])
      for (const tool of TOOLS[server] ?? [])
        expect(
          outcome(now, environment, server, tool),
          `${server}__${tool} in ${environment.key}`,
        ).toEqual(outcome(then, environment, server, tool));
}

/** The composed policy, every file folded in, and each environment's view of it. */
function composed(fixture: Fixture): {
  content: string;
  keys: string[];
  views: Map<string, string>;
} {
  const rootAliases = serverAliases(fixture.root);
  const root = expandRepositoryIncludes({
    content: fixture.root,
    files: new Map(Object.entries(fixture.files)),
    serverTools: rootTools(fixture),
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
      ["default", ...fixture.environments.map(({ key }) => key)].map((key) => [
        key,
        environmentView({ composed: lowered.content, key, keys: lowered.keys }),
      ]),
    ),
  };
}

/** The tools the root's server files' catch-alls are written out for: every environment's. */
function rootTools(fixture: Fixture) {
  return toolsReached({
    namespaces: Object.keys(fixture.files).flatMap(
      (path) => serverRulesNamespace(FOLDER, path) ?? [],
    ),
    aliases: serverAliases(fixture.root),
    servers: [
      ...fixture.defaultServers,
      ...fixture.environments.flatMap((environment) => [
        ...environment.servers,
        ...(environment.untold ?? []),
      ]),
    ],
  });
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
