import { parse } from "smol-toml";
import { describe, expect, test } from "vitest";
import { includedFileErrors, withServerRulesPrefix } from "./policy-text";

const SOURCE = `# Guardrails rules for the MCP server jira (tools jira__*).
[policy]
version = 2

# jira__create_issue: writes need a trusted caller.
[[policy.tool]]
name = "jira__create_issue(project:\\"OPS\\")"
requires = { trust = "trusted" }
annotator = "jira.issue-check"

[[policy.tool]]
name = "mcp/jira/search"
delta = {}

[[policy.tool]]
name = "search"
server = "jira"
delta = { tags = ["jira"] }

[[policy.tool]]
name = 'jira__*'
delta = { audience = ["self"] }

[[policy.annotator]]
name = "jira.issue-check"
builtin = "archestra"

[policy.deployment]
confined_results = ["jira__create_issue(project:\\"OPS\\")"]
`;

describe("withServerRulesPrefix", () => {
  test("rewrites every reference to the source's prefix and keeps the comments", () => {
    const copied = withServerRulesPrefix({
      content: SOURCE,
      from: "jira",
      to: "jira-copy",
    });
    // Comments stay, with the names in them rewritten.
    expect(copied).toContain(
      "# Guardrails rules for the MCP server jira (tools jira-copy__*).",
    );
    expect(copied).toContain(
      "# jira-copy__create_issue: writes need a trusted caller.",
    );
    const policy = (
      parse(copied) as {
        policy: {
          tool: Array<Record<string, unknown>>;
          annotator: Array<{ name: string }>;
          deployment: { confined_results: string[] };
        };
      }
    ).policy;
    expect(policy.tool.map((rule) => rule.name)).toEqual([
      'jira-copy__create_issue(project:"OPS")',
      "mcp/jira-copy/search",
      "search",
      "jira-copy__*",
    ]);
    expect(policy.tool[0]?.annotator).toBe("jira-copy.issue-check");
    expect(policy.tool[2]?.server).toBe("jira-copy");
    // A tag that only spells the name is not a reference to the prefix.
    expect(policy.tool[2]?.delta).toEqual({ tags: ["jira"] });
    expect(policy.annotator.map((entry) => entry.name)).toEqual([
      "jira-copy.issue-check",
    ]);
    expect(policy.deployment.confined_results).toEqual([
      'jira-copy__create_issue(project:"OPS")',
    ]);
    // The copy passes the same check Git sync makes on the clone's file.
    expect(includedFileErrors("mcp/jira-copy.toml", copied, "mcp")).toEqual([]);
    expect(includedFileErrors("mcp/jira.toml", SOURCE, "mcp")).toEqual([]);
  });

  test("a name the text cannot rewrite in place is written out whole, without comments", () => {
    // A bare key that holds the prefix reads back differently from the
    // rewritten document, so the whole file is written again.
    const source = `# keep me
[policy]
version = 2

[[policy.tool]]
name = "jira__search"
delta = { jira__search = "x" }
`;
    const copied = withServerRulesPrefix({
      content: source,
      from: "jira",
      to: "jira-copy",
    });
    expect(copied).not.toContain("# keep me");
    expect(parse(copied)).toEqual({
      policy: {
        version: 2,
        tool: [
          { name: "jira-copy__search", delta: { "jira-copy__search": "x" } },
        ],
      },
    });
  });
});
