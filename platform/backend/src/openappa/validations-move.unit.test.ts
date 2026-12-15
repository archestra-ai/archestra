import { describe, expect, test } from "vitest";
import { plannedValidationsMove, traceCalls } from "./validations-move";

const LAUNCH = "1a2efd78-e515-4d1a-a896-63031775fdb0";
const EXPLORE = "4803e4de-936b-462c-b841-ae64bf683c12";

const REFUND = {
  path: "traces/refund.appa",
  content: [
    "# Refunds wait for a person",
    "mcp/payments_api/refund_payment {",
    '  payment_id: "pay_123"',
    "}",
    "expect authority hitl",
    "",
  ].join("\n"),
};

const environment = (
  key: string,
  servers: string[],
  /** The validations it holds: each one's text, by file name. */
  held: Record<string, string> = {},
  level = "",
) => ({ key, servers, held: new Map(Object.entries(held)), level });

const plan = (params: Partial<Parameters<typeof plannedValidationsMove>[0]>) =>
  plannedValidationsMove({
    validations: [REFUND],
    environments: [
      environment(LAUNCH, ["payments_api"]),
      environment(EXPLORE, ["payments_api"]),
    ],
    carried: [
      { key: LAUNCH, prefix: "payments_api" },
      { key: EXPLORE, prefix: "payments_api" },
    ],
    root: "",
    rootFiles: [],
    collection: { files: 1, bytes: 100 },
    ...params,
  });

describe("validations that go along with a move of servers' rules", () => {
  test("a validation is copied into every environment the rules move into, and leaves once each holds it", () => {
    const move = plan({});
    expect(move.copies).toEqual(
      new Map([
        [LAUNCH, new Map([["refund.appa", REFUND.content]])],
        [EXPLORE, new Map([["refund.appa", REFUND.content]])],
      ]),
    );
    expect(move.removed).toEqual(["traces/refund.appa"]);
    expect(move.validations).toEqual([
      {
        path: "traces/refund.appa",
        name: "refund.appa",
        copiedTo: [LAUNCH, EXPLORE],
        kept: [],
      },
    ]);
    expect(move.overLimit).toBeNull();
  });

  test("it stays while an environment with a server it calls holds no copy", () => {
    // The rules move into Launch alone: Explore still has the server.
    const move = plan({ carried: [{ key: LAUNCH, prefix: "payments_api" }] });
    expect([...move.copies.keys()]).toEqual([LAUNCH]);
    expect(move.removed).toEqual([]);
    expect(move.validations[0]?.kept).toEqual([
      { kind: "uncopied", environments: [EXPLORE] },
    ]);
    // The later move into Explore finds Launch's copy, and takes it out.
    const later = plan({
      environments: [
        environment(LAUNCH, ["payments_api"], {
          "refund.appa": REFUND.content,
        }),
        environment(EXPLORE, ["payments_api"]),
      ],
      carried: [{ key: EXPLORE, prefix: "payments_api" }],
    });
    expect([...later.copies.keys()]).toEqual([EXPLORE]);
    expect(later.removed).toEqual(["traces/refund.appa"]);
  });

  test("an environment's own validation of that name stays as it is, and does not stand in for the built-in environment's", () => {
    const own = "mcp/payments_api/refund_payment {}\nexpect allow\n";
    const move = plan({
      environments: [
        environment(LAUNCH, ["payments_api"], { "refund.appa": own }),
        environment(EXPLORE, ["payments_api"]),
      ],
    });
    expect([...move.copies.keys()]).toEqual([EXPLORE]);
    expect(move.validations[0]?.copiedTo).toEqual([EXPLORE]);
    // Launch says something else under that name: the built-in
    // environment's stays, checked there as before.
    expect(move.removed).toEqual([]);
    expect(move.validations[0]?.kept).toEqual([
      { kind: "different", environments: [LAUNCH] },
    ]);
  });

  test("a copy an environment's folder would not hold is not made, and the built-in environment's stays", () => {
    const move = plan({
      environments: [
        { ...environment(LAUNCH, ["payments_api"]), holds: () => false },
        environment(EXPLORE, ["payments_api"]),
      ],
    });
    expect([...move.copies.keys()]).toEqual([EXPLORE]);
    expect(move.removed).toEqual([]);
    expect(move.validations[0]?.kept).toEqual([
      { kind: "unreadable_copy", environments: [LAUNCH] },
    ]);
  });

  test("a validation that calls no server whose rules move is left alone", () => {
    const move = plan({
      validations: [
        { path: "traces/docs.appa", content: "mcp/docs/search {}\n" },
      ],
      environments: [environment(LAUNCH, ["payments_api", "docs"])],
      carried: [{ key: LAUNCH, prefix: "payments_api" }],
    });
    expect(move).toEqual({
      copies: new Map(),
      removed: [],
      validations: [],
      overLimit: null,
    });
  });

  test("it stays when it makes a call the policy itself rules", () => {
    const content = [
      "mcp/payments_api/refund_payment {}",
      "expect authority hitl",
      "host/shell/run {}",
      "expect deny",
      "mcp/archestra/whoami {}",
      "",
    ].join("\n");
    const move = plan({
      validations: [{ path: "traces/mixed.appa", content }],
    });
    // Copied all the same: each environment checks its own server's rules.
    expect([...move.copies.keys()]).toEqual([LAUNCH, EXPLORE]);
    expect(move.removed).toEqual([]);
    expect(move.validations[0]?.kept).toEqual([
      {
        kind: "other_calls",
        calls: ["host/shell/run", "mcp/archestra/whoami"],
      },
    ]);
  });

  test("it stays while the root keeps a rule that could rule one of its calls", () => {
    const keeps = (
      root: string,
      rootFiles: Array<{ text: string; namespace: string | null }> = [],
    ) => plan({ root, rootFiles }).validations[0]?.kept;
    expect(
      keeps(
        '[[policy.tool]]\nname = "payments_api__refund_payment"\ndecision = "ask"\n',
      ),
    ).toEqual([
      {
        kind: "root_rule",
        server: "payments_api",
        tool: "refund_payment",
        rule: "payments_api__refund_payment",
      },
    ]);
    // A bare tool name rules that tool of any server.
    expect(
      keeps('[[policy.tool]]\nname = "refund_payment"\ndecision = "ask"\n'),
    ).toEqual([
      expect.objectContaining({ kind: "root_rule", rule: "refund_payment" }),
    ]);
    // A server file the root still folds in rules every tool of its server.
    expect(
      keeps("", [
        {
          namespace: "payments_api",
          text: '[[policy.tool]]\nname = "payments_api__*"\ndecision = "allow"\n',
        },
      ]),
    ).toEqual([
      expect.objectContaining({ kind: "root_rule", rule: "payments_api__*" }),
    ]);
    // A name the root's own [aliases.mcp] line binds to the server rules it.
    expect(
      keeps(
        '[aliases.mcp]\npay = ["payments_api"]\n\n[[policy.tool]]\nname = "pay__refund_payment"\ndecision = "ask"\n',
      ),
    ).toEqual([
      expect.objectContaining({
        kind: "root_rule",
        rule: "pay__refund_payment",
      }),
    ]);
    // Another tool's rule, another server's, a host's tool and the wildcard
    // rule none of its calls.
    expect(
      keeps(
        [
          '[[policy.tool]]\nname = "payments_api__get_payment"\ndecision = "allow"',
          '[[policy.tool]]\nname = "docs__search"\ndecision = "allow"',
          '[[policy.tool]]\nname = "host/shell/run"\ndecision = "deny"',
          '[[policy.tool]]\nname = "*"\ndecision = "ask"',
          "",
        ].join("\n\n"),
      ),
    ).toEqual([]);
  });

  test("a text that is laid out as no validation is copied nowhere and stays", () => {
    const move = plan({
      validations: [
        {
          path: "traces/odd.appa",
          content: "mcp/payments_api/refund_payment { payment_id: 1 }\n",
        },
      ],
    });
    expect(move.validations).toEqual([]);
    expect(move.copies.size).toBe(0);
  });

  test("of two validations of one file name the first by path goes, and the other stays", () => {
    const move = plan({
      validations: [
        { path: "other/refund.appa", content: REFUND.content },
        { path: "checks/refund.appa", content: `${REFUND.content}# second\n` },
      ],
      collection: { files: 2, bytes: 200 },
    });
    expect(move.copies.get(LAUNCH)?.get("refund.appa")).toBe(
      `${REFUND.content}# second\n`,
    );
    expect(move.removed).toEqual(["checks/refund.appa"]);
    expect(move.validations[1]).toEqual({
      path: "other/refund.appa",
      name: "refund.appa",
      copiedTo: [],
      kept: [{ kind: "same_name", path: "checks/refund.appa" }],
    });
    // It never leaves for the first one's copies: a later move finds every
    // environment holding another validation under its name.
    const second = `${REFUND.content}# second\n`;
    const later = plan({
      validations: [{ path: "other/refund.appa", content: REFUND.content }],
      environments: [
        environment(LAUNCH, ["payments_api"], { "refund.appa": second }),
        environment(EXPLORE, ["payments_api"], { "refund.appa": second }),
      ],
    });
    expect(later.copies.size).toBe(0);
    expect(later.removed).toEqual([]);
    expect(later.validations[0]?.kept).toEqual([
      { kind: "different", environments: [LAUNCH, EXPLORE] },
    ]);
    // Two that say the same thing are one validation: both leave for it.
    const twins = plan({
      validations: [
        { path: "other/refund.appa", content: REFUND.content },
        { path: "checks/refund.appa", content: REFUND.content },
      ],
      collection: { files: 2, bytes: 200 },
    });
    expect(twins.removed).toEqual(["checks/refund.appa", "other/refund.appa"]);
    expect(twins.copies.get(EXPLORE)?.size).toBe(1);
  });

  test("copies the collection cannot hold are not made, and nothing leaves", () => {
    const move = plan({ collection: { files: 32, bytes: 100 } });
    expect(move.copies.size).toBe(0);
    expect(move.removed).toEqual([]);
    expect(move.overLimit).toEqual({
      files: 33,
      bytes: 100 + Buffer.byteLength(REFUND.content),
    });
    expect(move.validations[0]?.copiedTo).toEqual([]);
    // One more file fits: two copies in, the built-in environment's out.
    expect(
      plan({ collection: { files: 31, bytes: 100 } }).overLimit,
    ).toBeNull();
  });

  test("a collection already past its limits still lets a validation leave for the copies the environments hold", () => {
    // Under Git sync the environments' folders add to the policy's own 32.
    const move = plan({
      environments: [
        environment(LAUNCH, ["payments_api"], {
          "refund.appa": REFUND.content,
        }),
        environment(EXPLORE, ["payments_api"], {
          "refund.appa": REFUND.content,
        }),
      ],
      collection: { files: 34, bytes: 100 },
    });
    expect(move.copies.size).toBe(0);
    expect(move.removed).toEqual(["traces/refund.appa"]);
    expect(move.overLimit).toBeNull();
  });
});

describe("the built-in environment's validations, which are checked against the policy itself", () => {
  const LEDGER = {
    path: "traces/ledger.appa",
    content: "mcp/ledger/export {}\nexpect authority hitl\n",
  };
  const ledgerRule =
    '[[policy.tool]]\nname = "ledger__export"\nrequires = { attention = ["human-approval"] }\n';

  test("a validation of a server only the built-in environment holds is in its place: nothing is copied and nothing is said about it", () => {
    expect(
      plan({
        validations: [LEDGER, REFUND],
        defaultServers: ["ledger"],
        root: ledgerRule,
      }).validations.map(({ path }) => path),
    ).toEqual(["traces/refund.appa"]);
    expect(
      plan({
        validations: [LEDGER],
        defaultServers: ["ledger"],
        root: ledgerRule,
      }),
    ).toEqual({
      copies: new Map(),
      removed: [],
      validations: [],
      overLimit: null,
    });
  });

  test("a validation of a server the built-in environment and another both hold is copied into the other and stays", () => {
    const params = {
      validations: [LEDGER],
      environments: [environment(LAUNCH, ["ledger"])],
      carried: [{ key: LAUNCH, prefix: "ledger" }],
      defaultServers: ["ledger"],
    };
    // The rule stays in the root for the built-in environment's server.
    const move = plan({ ...params, root: ledgerRule });
    expect(move.copies).toEqual(
      new Map([[LAUNCH, new Map([["ledger.appa", LEDGER.content]])]]),
    );
    expect(move.removed).toEqual([]);
    expect(move.validations).toEqual([
      {
        path: "traces/ledger.appa",
        name: "ledger.appa",
        copiedTo: [LAUNCH],
        // Named once: the rule the root keeps for that call adds nothing.
        kept: [{ kind: "other_calls", calls: ["mcp/ledger/export"] }],
      },
    ]);
    // With no rule for it in the root, it still checks the built-in
    // environment's own server there, and stays.
    expect(plan({ ...params, root: "" }).removed).toEqual([]);
  });

  test("a validation of a server only other environments hold is copied into each and leaves once the rules it checks left the root", () => {
    const params = {
      validations: [LEDGER],
      environments: [environment(LAUNCH, ["ledger"])],
      carried: [{ key: LAUNCH, prefix: "ledger" }],
      defaultServers: [],
    };
    const left = plan({ ...params, root: "" });
    expect([...left.copies.keys()]).toEqual([LAUNCH]);
    expect(left.removed).toEqual(["traces/ledger.appa"]);
    expect(left.validations[0]?.kept).toEqual([]);
    // While the root keeps the rule, it is copied and stays.
    const kept = plan({ ...params, root: ledgerRule });
    expect([...kept.copies.keys()]).toEqual([LAUNCH]);
    expect(kept.removed).toEqual([]);
    expect(kept.validations[0]?.kept).toEqual([
      {
        kind: "root_rule",
        server: "ledger",
        tool: "export",
        rule: "ledger__export",
      },
    ]);
  });
});

describe("the calls a validation proposes", () => {
  test("each call is read where the trace parser opens one", () => {
    expect(
      traceCalls(
        [
          "# a comment with mcp/files/read {",
          "  mcp/payments_api/refund_payment {",
          '  note: "mcp/files/read { not a call"',
          '  nested: {"a": {"b": 1}}',
          "}",
          "expect authority hitl",
          "mcp/docs/search {}",
          "host/shell/run {",
          "}\r",
          "expect deny",
          "appa/do_something {",
          '  requires: {"trust": "trusted"}',
          "}",
          "",
        ].join("\n"),
      ),
    ).toEqual([
      "mcp/payments_api/refund_payment",
      "mcp/docs/search",
      "host/shell/run",
      "appa/do_something",
    ]);
    expect(traceCalls("")).toEqual([]);
  });

  test("a text the parser would refuse the layout of names no calls", () => {
    for (const text of [
      "mcp/files/read { path: 1 }\n",
      "mcp/files/read {\n  path: 1\n",
      "expect allow\n",
      "mcp/files/read {}\nsomething else\n",
    ])
      expect(traceCalls(text), text).toBeNull();
  });
});
