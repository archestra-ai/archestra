import { parse } from "smol-toml";
import { describe, expect, test } from "vitest";
import {
  carriedPolicyText,
  carryOverBranch,
  carryOverOf,
  isCarryOverBranch,
  isServerRulesBranch,
  namesServerGuardrails,
  withCarryOver,
  withRequester,
} from "./policy-text";

/** A root every server shares, with payments_api's guardrails among the rest. */
const ROOT = `include = ["bundled:archestra@1", "mcp/payments_api.toml"]

[aliases.mcp]
archestra = ["archestra"]
payments = ["payments_api", "helpdesk"]

[policy]
version = 2

[policy.deployment]
confined_results = ["payments_api__export_ledger", "helpdesk__read_ticket"]

# Refunds need a trusted caller.
[[policy.tool]]
name = "payments_api__refund_payment"
requires = { trust = "trusted" }
annotator = "payments_api.refund-check" # payments_api__refund_payment's own check

[[policy.tool]]
name = "export_ledger"
server = "payments_api"
delta = {}

# A bare name governs every server's read_ticket already.
[[policy.tool]]
name = "read_ticket"
delta = {}

[[policy.tool]]
name = "mcp/payments_api/get_invoice"
delta = { trust = "suspicious" }

[[policy.tool]]
name = "payments_api__close_account"

[policy.tool.requires]
trust = "trusted"

[[policy.tool]]
name = "helpdesk__close_ticket"
delta = {}

[[policy.annotator]]
name = "payments_api.refund-check"
builtin = "archestra"
`;

type Document = {
  include: string[];
  aliases: { mcp: Record<string, string[]> };
  policy: {
    deployment: { confined_results: string[] };
    tool: Array<Record<string, unknown>>;
    annotator: Array<{ name: string }>;
  };
};

const read = (text: string) => parse(text) as unknown as Document;

describe("carriedPolicyText", () => {
  test("a copy writes each of the server's own rules again for the clone right after it, and names the clone beside the server in every list", () => {
    const copied = carriedPolicyText({
      content: ROOT,
      mode: "copy",
      from: "payments_api",
      to: "payments_launch",
      folder: "mcp",
      serverFile: true,
    });
    const document = read(copied);
    expect(
      document.policy.tool.map((rule) => [rule.name, rule.server]),
    ).toEqual([
      ["payments_api__refund_payment", undefined],
      ["payments_launch__refund_payment", undefined],
      ["export_ledger", "payments_api"],
      ["export_ledger", "payments_launch"],
      ["read_ticket", undefined],
      ["mcp/payments_api/get_invoice", undefined],
      ["mcp/payments_launch/get_invoice", undefined],
      ["payments_api__close_account", undefined],
      ["payments_launch__close_account", undefined],
      ["helpdesk__close_ticket", undefined],
    ]);
    // A rule's own tables come with it; the annotator it routes to stays.
    expect(document.policy.tool[8]).toEqual({
      name: "payments_launch__close_account",
      requires: { trust: "trusted" },
    });
    expect(document.policy.tool[1]).toEqual({
      name: "payments_launch__refund_payment",
      requires: { trust: "trusted" },
      annotator: "payments_api.refund-check",
    });
    expect(document.policy.annotator).toEqual([
      { name: "payments_api.refund-check", builtin: "archestra" },
    ]);
    expect(document.policy.deployment.confined_results).toEqual([
      "payments_api__export_ledger",
      "payments_launch__export_ledger",
      "helpdesk__read_ticket",
    ]);
    expect(document.aliases.mcp).toEqual({
      archestra: ["archestra"],
      payments: ["payments_api", "payments_launch", "helpdesk"],
    });
    expect(document.include).toEqual([
      "bundled:archestra@1",
      "mcp/payments_api.toml",
      "mcp/payments_launch.toml",
    ]);
    // Edited in place: every comment stays, the copy's with the clone's names.
    expect(copied).toContain(
      '# Refunds need a trusted caller.\n[[policy.tool]]\nname = "payments_api__refund_payment"',
    );
    expect(copied).toContain(
      "# A bare name governs every server's read_ticket already.",
    );
    expect(copied).toContain(
      'annotator = "payments_api.refund-check" # payments_launch__refund_payment\'s own check',
    );
  });

  test("a move rewrites every one of the server's names, its file's include entry with them", () => {
    const moved = carriedPolicyText({
      content: ROOT,
      mode: "move",
      from: "payments_api",
      to: "payments_v2",
      folder: "mcp",
      serverFile: true,
    });
    const document = read(moved);
    expect(
      document.policy.tool.map((rule) => [rule.name, rule.server]),
    ).toEqual([
      ["payments_v2__refund_payment", undefined],
      ["export_ledger", "payments_v2"],
      ["read_ticket", undefined],
      ["mcp/payments_v2/get_invoice", undefined],
      ["payments_v2__close_account", undefined],
      ["helpdesk__close_ticket", undefined],
    ]);
    // The annotator keeps its name: in a shared file any rule may route to it.
    expect(document.policy.tool[0]?.annotator).toBe(
      "payments_api.refund-check",
    );
    expect(document.policy.deployment.confined_results).toEqual([
      "payments_v2__export_ledger",
      "helpdesk__read_ticket",
    ]);
    expect(document.aliases.mcp.payments).toEqual(["payments_v2", "helpdesk"]);
    expect(document.include).toEqual([
      "bundled:archestra@1",
      "mcp/payments_v2.toml",
    ]);
    expect(moved).toContain("# payments_v2__refund_payment's own check");
    expect(moved).toContain("# Refunds need a trusted caller.");
  });

  test("the include entry follows only a file that goes too, and a glob already takes the clone's", () => {
    const without = read(
      carriedPolicyText({
        content: ROOT,
        mode: "move",
        from: "payments_api",
        to: "payments_v2",
        folder: "mcp",
        serverFile: false,
      }),
    );
    expect(without.include).toEqual([
      "bundled:archestra@1",
      "mcp/payments_api.toml",
    ]);
    const glob = `include = ["mcp/*.toml"]\n${ROOT.slice(ROOT.indexOf("\n"))}`;
    expect(
      read(
        carriedPolicyText({
          content: glob,
          mode: "copy",
          from: "payments_api",
          to: "payments_launch",
          folder: "mcp",
          serverFile: true,
        }),
      ).include,
    ).toEqual(["mcp/*.toml"]);
  });

  test("a document that names nothing of the server comes back as it was, byte for byte", () => {
    for (const mode of ["copy", "move"] as const)
      expect(
        carriedPolicyText({
          content: ROOT,
          mode,
          from: "github",
          to: "github_copy",
          folder: "mcp",
          serverFile: true,
        }),
      ).toBe(ROOT);
  });

  test("a tool is the server's by its last separator: pay__x__run is pay__x's, not pay's", () => {
    const content = `[policy]
version = 2

[[policy.tool]]
name = "pay__x__run"
delta = {}

[[policy.tool]]
name = "pay__run"
delta = {}
`;
    const copied = read(
      carriedPolicyText({
        content,
        mode: "copy",
        from: "pay",
        to: "pay_copy",
        folder: "mcp",
        serverFile: false,
      }),
    );
    expect(copied.policy.tool.map((rule) => rule.name)).toEqual([
      "pay__x__run",
      "pay__run",
      "pay_copy__run",
    ]);
  });

  test("a layout the edit cannot follow is written out again whole, with the same meaning", () => {
    // Rules written inline have no header to copy a block from.
    const inline = `[policy]
version = 2
tool = [{ name = "jira__create_issue", delta = {} }]
`;
    const copied = read(
      carriedPolicyText({
        content: inline,
        mode: "copy",
        from: "jira",
        to: "jira_copy",
        folder: "mcp",
        serverFile: false,
      }),
    );
    expect(copied.policy.tool).toEqual([
      { name: "jira__create_issue", delta: {} },
      { name: "jira_copy__create_issue", delta: {} },
    ]);
    // An alias that names both prefixes names the new one once after a move.
    const both = `[aliases.mcp]\npayments = ["payments_api", "payments_v2"]\n`;
    expect(
      read(
        carriedPolicyText({
          content: both,
          mode: "move",
          from: "payments_api",
          to: "payments_v2",
          folder: "mcp",
          serverFile: false,
        }),
      ).aliases.mcp.payments,
    ).toEqual(["payments_v2"]);
  });

  test("an argument selector, its escapes and a literal string stay as written", () => {
    const content = `[policy]
version = 2

[[policy.tool]]
name = "jira__create_issue(project:\\"OPS\\")"
requires = { trust = "trusted" }

[[policy.tool]]
name = 'jira__*'
delta = {}
`;
    const copied = carriedPolicyText({
      content,
      mode: "copy",
      from: "jira",
      to: "jira_ops",
      folder: "mcp",
      serverFile: false,
    });
    expect(copied).toContain(
      'name = "jira_ops__create_issue(project:\\"OPS\\")"',
    );
    expect(copied).toContain("name = 'jira_ops__*'");
    expect(read(copied).policy.tool.map((rule) => rule.name)).toEqual([
      'jira__create_issue(project:"OPS")',
      'jira_ops__create_issue(project:"OPS")',
      "jira__*",
      "jira_ops__*",
    ]);
  });
});

describe("namesServerGuardrails", () => {
  test("a rule, a listed tool or an alias target of the server counts; a bare name, another server's and an annotator do not", () => {
    expect(
      namesServerGuardrails({ content: ROOT, prefix: "payments_api" }),
    ).toBe(true);
    expect(
      namesServerGuardrails({
        content: `[aliases.mcp]\npayments = ["payments_api"]\n`,
        prefix: "payments_api",
      }),
    ).toBe(true);
    expect(
      namesServerGuardrails({
        content: `[policy]\nversion = 2\n\n[[policy.tool]]\nname = "read_ticket"\ndelta = {}\n\n[[policy.annotator]]\nname = "github.check"\nbuiltin = "archestra"\n`,
        prefix: "github",
      }),
    ).toBe(false);
    expect(namesServerGuardrails({ content: ROOT, prefix: "github" })).toBe(
      false,
    );
  });
});

describe("the carry-over's commit trailer and branch", () => {
  test("the trailer joins the requester's and reads back as the one carry-over", () => {
    const message = withCarryOver(
      withRequester("Guardrails rules for payments_launch", "pat@example.com"),
      { mode: "copy", from: "payments_api", to: "payments_launch" },
    );
    expect(message).toBe(
      "Guardrails rules for payments_launch\n\nRequested-by: pat@example.com\nCarries-guardrails: copy payments_api payments_launch",
    );
    expect(carryOverOf(message)).toEqual({
      mode: "copy",
      from: "payments_api",
      to: "payments_launch",
    });
    expect(withCarryOver("Title", { mode: "move", from: "a", to: "b" })).toBe(
      "Title\n\nCarries-guardrails: move a b",
    );
  });

  test("none, two different ones, or one onto the same prefix name no carry-over", () => {
    expect(carryOverOf("Guardrails rules for jira")).toBeNull();
    expect(
      carryOverOf(
        "Title\n\nCarries-guardrails: copy a b\nCarries-guardrails: move a c",
      ),
    ).toBeNull();
    expect(carryOverOf("Title\n\nCarries-guardrails: move a a")).toBeNull();
    expect(carryOverOf("Title\n\nCarries-guardrails: swap a b")).toBeNull();
  });

  test("a carry-over branch is told apart from a server rules branch", () => {
    const branch = carryOverBranch("payments_launch", "0a1b2c3d");
    expect(branch).toBe(
      "archestra/openappa-carry-over-payments_launch-0a1b2c3d",
    );
    expect(isCarryOverBranch(branch)).toBe(true);
    expect(isServerRulesBranch(branch)).toBe(false);
    expect(
      isCarryOverBranch("archestra/openappa-server-payments_api-0a1b2c3d"),
    ).toBe(false);
    expect(isCarryOverBranch("archestra/openappa-carry-over-x")).toBe(false);
  });
});
