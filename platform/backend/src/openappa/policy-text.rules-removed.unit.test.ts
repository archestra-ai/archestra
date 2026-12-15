import { describe, expect, test } from "vitest";
import { serverGuardrailsOf, withRulesRemoved } from "./policy-text";

const ROOT = `# The organization's policy.
include = ["batteries/github/appa.toml"]

[aliases.mcp]
github = ["github_work", "payments_api"]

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
name = "payments_api__refund_payment(amount:*)"
annotator = "refund-check"

[[policy.tool]]
name = "payments_api__refund_payment(amount:*)"
server = "ledger"
delta = {}

[[policy.tool]]
name = "github__create_issue"
delta = {}

[policy.deployment]
# Results kept to the session.
confined_results = ["payments_api__get_invoice", "payments_api__refund_payment(amount:*)", "github__create_issue"]
`;

describe("withRulesRemoved", () => {
  test("takes out only those rules, with the comments over them, and the confined tools no rule left names; aliases, include, annotators and other comments stay", () => {
    expect(withRulesRemoved({ content: ROOT, rules: new Set([0, 1]) }))
      .toBe(`# The organization's policy.
include = ["batteries/github/appa.toml"]

[aliases.mcp]
github = ["github_work", "payments_api"]

[policy]
version = 2

[[policy.annotator]]
name = "refund-check"
builtin = "archestra"

[[policy.tool]]
name = "payments_api__refund_payment(amount:*)"
server = "ledger"
delta = {}

[[policy.tool]]
name = "github__create_issue"
delta = {}

[policy.deployment]
# Results kept to the session.
confined_results = ["payments_api__refund_payment(amount:*)", "github__create_issue"]
`);
  });

  test("a confined_results list it empties goes with its key, and no rule left takes the [[policy.tool]] key along", () => {
    const content = `[policy]
version = 2

[[policy.tool]]
name = "ledger__export"
delta = {}

[policy.deployment]
confined_results = ["ledger__export"]
`;
    expect(withRulesRemoved({ content, rules: new Set([0]) })).toBe(
      "[policy]\nversion = 2\n",
    );
    expect(withRulesRemoved({ content, rules: new Set() })).toBe(content);
  });

  test("is null for rules it cannot tell apart in the text", () => {
    const content = `[policy]
version = 2
tool = [{ name = "ledger__export", delta = {} }]
`;
    expect(withRulesRemoved({ content, rules: new Set([0]) })).toBeNull();
  });
});

describe("serverGuardrailsOf, picking rules", () => {
  test("takes only the rules picked, and leaves out those the text they go into holds under the same key", () => {
    expect(
      serverGuardrailsOf({
        content: ROOT,
        from: ["payments_api", "github"],
        to: null,
        annotators: false,
        rules: new Set([0, 1, 3]),
        unless: `[[policy.tool]]
name = "github__create_issue"
requires = { trust = "trusted" }
`,
      }),
    ).toBe(`# Invoices are read by anyone.
[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}

# Refunds are checked first.
[[policy.tool]]
name = "payments_api__refund_payment(amount:*)"
annotator = "refund-check"

[policy.deployment]
confined_results = ["payments_api__get_invoice", "payments_api__refund_payment(amount:*)"]
`);
  });
});
