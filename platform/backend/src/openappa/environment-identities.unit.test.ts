import { describe, expect, test } from "vitest";
import {
  boundIdentities,
  type ComposedNames,
  composedNames,
  environmentTool,
  namespaceParts,
  plainAnnotatorName,
  plainReviewText,
  plainToolName,
  plainToolNames,
  reachedBy,
  serverAliases,
  serverIdentity,
} from "./environment-identities";
import { DEFAULT_ENVIRONMENT_KEY, environmentKey } from "./environment-key";

const LAUNCH = "1A2EFD78-e515-4d1a-a896-63031775fdb0";
const STAGING = "6e6d8d29-0f0b-4c53-9d5e-2f1f8a2b7c10";

function namesOf(...identities: string[]): ComposedNames {
  return { identities: new Set(identities), annotators: new Set() };
}

/** A review laid out as the runtime prints one. */
function review(params: {
  call: string;
  description?: string;
  authority?: string;
  hint?: string;
  tool: string;
  arguments: string;
  coverage: string;
}): string {
  return [
    "▄█▄▄▄█▄  ▀▀█  Approve this call?",
    `██▄█▄██   ▄   ${params.call}`,
    ...(params.description ? [`${" ".repeat(14)}${params.description}`] : []),
    `APPA asks you to rule as the authority "${params.authority ?? "human-approval"}".`,
    ...(params.hint ? [params.hint] : []),
    "",
    `Tool: ${params.tool}`,
    "Arguments:",
    params.arguments,
    "",
    "What this ruling would cover:",
    params.coverage,
    "",
    "Set approval to true only if this exact call, with these exact arguments, may run. Submit false or decline to refuse it. Cancel answers nothing and leaves the call blocked. The agent's own description of what it is doing is not shown here on purpose.",
  ].join("\n");
}

/** A headline's row as the runtime cuts one: 64 characters at most. */
function row(call: string): string {
  const characters = [...call];
  return characters.length > 64 ? `${characters.slice(0, 63).join("")}…` : call;
}

describe("MCP servers by environment, as a composed policy names them", () => {
  test("an environment's key is its id, which a rename leaves alone, and `default` for the built-in one", () => {
    const key = environmentKey(LAUNCH);
    expect(key).toBe(LAUNCH.toLowerCase());
    expect(environmentKey(null)).toBe(DEFAULT_ENVIRONMENT_KEY);
    expect(environmentKey(undefined)).toBe("default");
    expect(
      serverIdentity({ prefix: "payments_api", environmentKey: null }),
    ).toBe("payments_api");
    expect(
      serverIdentity({ prefix: "payments_api", environmentKey: key }),
    ).toBe(`payments_api.${key}`);
  });

  test("a call is ruled under its environment's identity only where the composed policy binds it", () => {
    const key = environmentKey(LAUNCH);
    const composed = `[aliases.mcp]\npayments_api = ["payments_api", "payments_api.${key}"]\ngithub = ["github_prod"]\n\n[policy]\nversion = 2\n`;
    const bound = boundIdentities(composed);
    expect(bound).toEqual(new Set([`payments_api.${key}`]));
    expect(
      environmentTool({
        tool: "payments_api__refund_payment",
        environmentKey: key,
        bound,
      }),
    ).toBe(`payments_api.${key}__refund_payment`);
    // Another environment's server of that name is not told apart here.
    expect(
      environmentTool({
        tool: "payments_api__refund_payment",
        environmentKey: environmentKey(STAGING),
        bound,
      }),
    ).toBe("payments_api__refund_payment");
    // The built-in environment's server is ruled under its plain name always,
    // whatever name the policy's author wrote as an alias target.
    expect(
      environmentTool({
        tool: "payments_api__refund_payment",
        environmentKey: DEFAULT_ENVIRONMENT_KEY,
        bound: new Set([...bound, "payments_api.default"]),
      }),
    ).toBe("payments_api__refund_payment");
    // A server the policy was not composed for, and a tool no server carries.
    expect(
      environmentTool({
        tool: "helpdesk__read_ticket",
        environmentKey: key,
        bound,
      }),
    ).toBe("helpdesk__read_ticket");
    expect(
      environmentTool({ tool: "read_file", environmentKey: key, bound }),
    ).toBe("read_file");
  });

  test("what the runtime says names a tool the way the agent calls it, not by its server's identity", () => {
    const key = environmentKey(LAUNCH);
    const names = namesOf(`payments_api.${key}`);
    const plain = (text: string) => plainToolNames({ text, names });

    // A block, as the agent and a reviewer read it.
    expect(
      plain(
        `[appa] Blocked: payments_api.${key}__refund_payment cannot run yet.\n\nWhy:\n  - requires attention: human-approval`,
      ),
    ).toBe(
      "[appa] Blocked: payments_api__refund_payment cannot run yet.\n\nWhy:\n  - requires attention: human-approval",
    );
    // The reviewed call's own name.
    expect(plain(`payments_api.${key}__refund_payment`)).toBe(
      "payments_api__refund_payment",
    );
    // A retry through the dispatch tool names the tool the agent holds.
    expect(
      plain(
        `[appa] Authorized. Call the archestra__run_tool tool again with exactly these arguments: {"tool_name":"payments_api.${key}__refund_payment","tool_args":{"payment_id":"pay_7781"}}`,
      ),
    ).toBe(
      '[appa] Authorized. Call the archestra__run_tool tool again with exactly these arguments: {"tool_name":"payments_api__refund_payment","tool_args":{"payment_id":"pay_7781"}}',
    );
  });

  test("the arguments a retry repeats, and names the policy does not bind, stay as they are", () => {
    const key = environmentKey(LAUNCH);
    const names = namesOf(`payments_api.${key}`);
    const plain = (text: string) => plainToolNames({ text, names });

    // The released call is compared by its arguments: a value that reads
    // like an identity is the caller's own text.
    const dispatched = `[appa] Authorized. Call the archestra__run_tool tool again with exactly these arguments: {"tool_name":"payments_api.${key}__refund_payment","tool_args":{"reason":"see payments_api.${key}__refund_payment"}}`;
    expect(plain(dispatched)).toBe(
      `[appa] Authorized. Call the archestra__run_tool tool again with exactly these arguments: {"tool_name":"payments_api__refund_payment","tool_args":{"reason":"see payments_api.${key}__refund_payment"}}`,
    );
    const direct = `[appa] Authorized. Call the payments_api.${key}__refund_payment tool again with exactly these arguments: {"reason":"see payments_api.${key}__refund_payment"}`;
    expect(plain(direct)).toBe(
      `[appa] Authorized. Call the payments_api__refund_payment tool again with exactly these arguments: {"reason":"see payments_api.${key}__refund_payment"}`,
    );

    // A tool's own first argument can be named `tool_name`: only a retry
    // through the dispatch tool starts with the tool to run.
    const grafana = namesOf("grafana.default");
    for (const text of [
      '[appa] Authorized. Call the web__post tool again with exactly these arguments: {"tool_name":"grafana.default/d/1","body":"x"}',
      '[appa] Authorized. Call the web__post tool again with exactly these arguments: {"tool_name": "grafana.default__get", "tool_args": {}}',
    ])
      expect(plainToolNames({ text, names: grafana })).toBe(text);
    expect(
      plainToolNames({
        text: '[appa] Authorized. Call the archestra__run_tool tool again with exactly these arguments: {"tool_name":"grafana.default__get","tool_args":{"tool_name":"grafana.default__get"}}',
        names: grafana,
      }),
    ).toBe(
      '[appa] Authorized. Call the archestra__run_tool tool again with exactly these arguments: {"tool_name":"grafana__get","tool_args":{"tool_name":"grafana.default__get"}}',
    );

    // Another server's name with a `.`, and a file name, are not identities.
    expect(plain("a.b-c__T.o-o_l cannot run yet.")).toBe(
      "a.b-c__T.o-o_l cannot run yet.",
    );
    expect(plain(`helpdesk.${key}__reply cannot run yet.`)).toBe(
      `helpdesk.${key}__reply cannot run yet.`,
    );
    expect(plain("Read notes.v2__final.md first.")).toBe(
      "Read notes.v2__final.md first.",
    );
    // Nothing composed: the text is returned as it is.
    expect(
      plainToolNames({
        text: `payments_api.${key}__refund_payment`,
        names: namesOf(),
      }),
    ).toBe(`payments_api.${key}__refund_payment`);
  });

  test("every name composition wrote is read back plainly, also a rule's for a server the environment does not hold yet", () => {
    const key = environmentKey(LAUNCH);
    // Launch holds payments_api, routes refunds to an annotator of its own,
    // and has a rule for a helpdesk server nobody installed there yet.
    const composed = [
      "[aliases.mcp]",
      `payments_api = ["payments_api", "payments_api.${key}"]`,
      `"pay.${key}" = ["payments_api.${key}"]`,
      'docs = ["docs_prod"]',
      "",
      "[policy]",
      "version = 2",
      "",
      "[[policy.annotator]]",
      `name = "refund-check.${key}"`,
      'builtin = "archestra"',
      "",
      "[[policy.annotator]]",
      'name = "archestra.llm-annotator"',
      'builtin = "archestra"',
      "",
      "[[policy.tool]]",
      `name = "helpdesk.${key}__reply"`,
      'requires = { trust = "trusted" }',
      "",
      "[[policy.tool]]",
      `name = "mcp/tickets.${key}/close"`,
      'requires = { trust = "trusted" }',
      "",
      "[[policy.tool]]",
      'name = "send"',
      `server = "mail.${key}"`,
      "",
      "[[policy.tool]]",
      'name = "payments_api__refund_payment"',
      "",
      "[[policy.tool]]",
      'name = "notes.v2__read"',
      "",
    ].join("\n");
    const names = composedNames(composed);
    expect(names.identities).toEqual(
      new Set([
        `payments_api.${key}`,
        `pay.${key}`,
        `helpdesk.${key}`,
        `tickets.${key}`,
        `mail.${key}`,
      ]),
    );
    expect(names.annotators).toEqual(new Set([`refund-check.${key}`]));
    // Only what the policy binds is a server a call can be ruled under.
    expect(boundIdentities(composed)).toEqual(new Set([`payments_api.${key}`]));

    expect(
      plainToolNames({
        text: `Accepting the narrowing blocks these tools for the rest of this session: \`helpdesk.${key}__reply\`, \`payments_api.${key}__refund_payment\`.`,
        names,
      }),
    ).toBe(
      "Accepting the narrowing blocks these tools for the rest of this session: `helpdesk__reply`, `payments_api__refund_payment`.",
    );
    expect(composedNames("[policy]\nversion = 2\n")).toEqual(namesOf());
    expect(composedNames("not toml =")).toEqual(namesOf());
  });

  test("a list names a tool once, however many environments hold a server of its name", () => {
    const launch = environmentKey(LAUNCH);
    const staging = environmentKey(STAGING);
    const names = namesOf(
      `payments_api.${launch}`,
      `payments_api.${staging}`,
      "payments_api.default",
    );
    const plain = (text: string) => plainToolNames({ text, names });
    const tool = (key: string, name: string) =>
      `\`payments_api.${key}__${name}\``;

    expect(
      plain(
        `needs sign-off for the rest of this session: ${tool(launch, "refund_payment")}, ${tool(staging, "refund_payment")}, ${tool("default", "refund_payment")}, \`payments_api__refund_payment\`.`,
      ),
    ).toBe(
      "needs sign-off for the rest of this session: `payments_api__refund_payment`.",
    );
    // The runtime counted the tools it left out, and some may be repeats.
    expect(
      plain(
        `blocks these tools: ${tool(launch, "get_payment")}, ${tool(launch, "refund_payment")}, ${tool(staging, "get_payment")}, ${tool(staging, "refund_payment")} and 2 more.`,
      ),
    ).toBe(
      "blocks these tools: `payments_api__get_payment`, `payments_api__refund_payment` and more.",
    );
    expect(
      plain(
        `after this, the agent can't use ${tool(launch, "refund_payment")}, ${tool(staging, "refund_payment")} or \`web__fetch\` in this conversation`,
      ),
    ).toBe(
      "after this, the agent can't use `payments_api__refund_payment` or `web__fetch` in this conversation",
    );
    expect(
      plain(
        `after this, ${tool(launch, "refund_payment")} and ${tool(staging, "refund_payment")} will need approval in this conversation`,
      ),
    ).toBe(
      "after this, `payments_api__refund_payment` will need approval in this conversation",
    );
    // A list with no repeat keeps its count.
    expect(
      plain(
        `blocks these tools: ${tool(launch, "get_payment")}, ${tool(launch, "refund_payment")} and 2 more.`,
      ),
    ).toBe(
      "blocks these tools: `payments_api__get_payment`, `payments_api__refund_payment` and 2 more.",
    );
  });

  test("only a list the plain names changed loses a repeat, and a stray backtick starts no list", () => {
    const staging = environmentKey(STAGING);
    const names = namesOf(`payments_api.${staging}`, "payments_api.default");
    const plain = (text: string) => plainToolNames({ text, names });
    const tool = (key: string, name: string) =>
      `\`payments_api.${key}__${name}\``;

    expect(
      plain(
        `Use the \` character. Then ${tool(staging, "a")}, ${tool("default", "a")} or ${tool(staging, "b")} stop.`,
      ),
    ).toBe(
      "Use the ` character. Then `payments_api__a` or `payments_api__b` stop.",
    );
    // Words that are no tools of the policy keep their repeat.
    expect(
      plain(
        `Blocked ${tool(staging, "a")}. The check prints \`ok\`, \`ok\` and \`fail\` for the three rows.`,
      ),
    ).toBe(
      "Blocked `payments_api__a`. The check prints `ok`, `ok` and `fail` for the three rows.",
    );
    // A list is split where one name ends and the next starts.
    expect(
      plain(
        `blocks: ${tool(staging, "a")}, ${tool("default", "a")}, ${tool(staging, "b")}, ${tool(staging, "c")}, ${tool(staging, "d")} and 2 more.`,
      ),
    ).toBe(
      "blocks: `payments_api__a`, `payments_api__b`, `payments_api__c`, `payments_api__d` and more.",
    );
  });

  test("a review names its tool plainly and shows the call's arguments exactly as they are", () => {
    const key = environmentKey(LAUNCH);
    const names = namesOf(`payments_api.${key}`, "grafana.default");
    const hint = "Check the dashboard at grafana.default/d/refunds first.";
    const pretty =
      '{\n  "note": "see payments_api.' +
      key +
      '__refund_payment",\n  "url": "http://grafana.default/api/dashboards/uid/abc123"\n}';

    // The row is full before the name ends: the cut name is the tool's.
    const cut = `payments_api.${key}__refund_payment`.slice(0, 63);
    expect(
      plainReviewText({
        text: review({
          call: `${cut}…`,
          hint,
          tool: `payments_api.${key}__refund_payment`,
          arguments: pretty,
          coverage: `  - after this, the agent can't use \`payments_api.${key}__export_ledger\` in this conversation`,
        }),
        names,
      }),
    ).toBe(
      review({
        call: "payments_api__refund_payment …",
        hint,
        tool: "payments_api__refund_payment",
        arguments: pretty,
        coverage:
          "  - after this, the agent can't use `payments_api__export_ledger` in this conversation",
      }),
    );
    // Another server's call: what it sends is the caller's own text.
    const fetch = review({
      call: 'web__fetch {"url":"http://grafana.default/api/dashboards/uid/a…',
      hint,
      tool: "web__fetch",
      arguments:
        '{\n  "url": "http://grafana.default/api/dashboards/uid/abc123"\n}',
      coverage: "  (none)",
    });
    expect(plainReviewText({ text: fetch, names })).toBe(fetch);
    // A short name fits the row with its arguments.
    expect(
      plainReviewText({
        text: review({
          call: 'grafana.default__get {"uid":"grafana.default/d"}',
          hint,
          tool: "grafana.default__get",
          arguments: '{\n  "uid": "grafana.default/d"\n}',
          coverage: "  (none)",
        }),
        names,
      }),
    ).toBe(
      review({
        call: 'grafana__get {"uid":"grafana.default/d"}',
        hint,
        tool: "grafana__get",
        arguments: '{\n  "uid": "grafana.default/d"\n}',
        coverage: "  (none)",
      }),
    );
  });

  test("a text that is not laid out as a review is returned as it is", () => {
    const names = namesOf("grafana.default");
    const lines = [
      "▄█▄▄▄█▄  ▀▀█  Approve this call?",
      '██▄█▄██   ▄   mcp/grafana.default/get {"uid":"grafana.default/d"}',
      'APPA asks you to rule as the authority "human-approval".',
      "",
      "Tool: mcp/grafana.default/get",
      "Arguments:",
      "{",
      '  "uid": "grafana.default/d"',
      "}",
      "",
      "What this ruling would cover:",
      "  (none)",
      "",
      "Set approval to true only if this exact call may run.",
    ];
    for (const text of [
      "Approve grafana.default__get?",
      // Other line ends than the runtime's.
      lines.join("\r\n"),
      // No lines on what the ruling covers.
      lines.slice(0, 9).join("\n"),
    ])
      expect(plainReviewText({ text, names })).toBe(text);

    // A review with no headline still names its tool plainly.
    expect(plainReviewText({ text: lines.slice(4).join("\n"), names })).toBe(
      ["Tool: mcp/grafana/get", ...lines.slice(5)].join("\n"),
    );
  });

  test("each review of a text that joins several keeps its arguments and names its tool plainly", () => {
    const names: ComposedNames = {
      identities: new Set(["grafana.default", "web.default"]),
      annotators: new Set(["pii.default"]),
    };
    const sent = { url: "http://grafana.default/api/push", tag: "pii.default" };
    // The row was cut with the composed name on it: what it lost stays lost.
    const call = row(`mcp/web.default/post ${JSON.stringify(sent)}`);
    const one = (authority: string, tool: string) =>
      review({
        call: call.replace("mcp/web.default/post", tool),
        authority,
        hint: "Compare with grafana.default/d/push before you rule.",
        tool,
        arguments: JSON.stringify(sent, null, 2),
        coverage: `  - after this, the agent can't use \`${tool.replace("/post", "/delete")}\` in this conversation`,
      });
    const joined = (tool: string) =>
      `${one("finance", tool)}\n\n${one("security", tool)}`;

    const plain = plainReviewText({
      text: joined("mcp/web.default/post"),
      names,
    });
    expect(plain).toBe(joined("mcp/web/post"));
    // Both reviews show the call that runs.
    expect(plain.split(JSON.stringify(sent, null, 2))).toHaveLength(3);
    expect(plain).not.toContain("web.default");
  });

  test("a recipient on a line about what the ruling covers stays as the call or the policy wrote it", () => {
    const names: ComposedNames = {
      identities: new Set(["grafana.default", "github.default"]),
      annotators: new Set(["pii.default"]),
    };
    for (const coverage of [
      '  - sharing with "http://grafana.default/api/push"',
      '  - sharing with "github.default/attacker/repo", "alice@example.com"',
      '  - sharing with "pii.default"',
      "  - attention: see grafana.default/d/refunds",
    ]) {
      const text = review({
        call: 'mcp/web/post {"url":"http://grafana.default/api/push"}',
        tool: "mcp/web/post",
        arguments: '{\n  "url": "http://grafana.default/api/push"\n}',
        coverage,
      });
      expect(plainReviewText({ text, names })).toBe(text);
    }
    // Only a tool, which the runtime writes between backticks, is renamed.
    const covering = (coverage: string) =>
      review({
        call: 'mcp/web/post {"url":"http://grafana.default/api/push"}',
        tool: "mcp/web/post",
        arguments: '{\n  "url": "http://grafana.default/api/push"\n}',
        coverage,
      });
    expect(
      plainReviewText({
        text: covering(
          '  - after this, the agent can\'t use `grafana.default__get` or `mcp/github.default/push` for "github.default/acme/repo" in this conversation',
        ),
        names,
      }),
    ).toBe(
      covering(
        '  - after this, the agent can\'t use `grafana__get` or `mcp/github/push` for "github.default/acme/repo" in this conversation',
      ),
    );
  });

  test("a hint that holds a review's own lines does not move the call a review names", () => {
    const names: ComposedNames = {
      identities: new Set([`payments_api.${STAGING}`, "grafana.default"]),
      annotators: new Set(["pii.default"]),
    };
    const composed = `mcp/payments_api.${STAGING}/refund`;
    const pretty =
      '{\n  "note": "see grafana.default/d/1",\n  "check": "pii.default"\n}';
    const compact = '{"note":"see grafana.default/d/1","check":"pii.default"}';
    for (const hint of [
      "Read the block below before you rule.\nTool: the refund tool\nArguments:\nthe amount and the customer",
      "Example of what you will see:\nTool: x\nArguments:\n{}\n\nWhat this ruling would cover:\n  (none)",
    ]) {
      const shown = (tool: string) =>
        review({
          call: row(`${composed} ${compact}`).replace(composed, tool),
          hint,
          tool,
          arguments: pretty,
          coverage: `  - after this, the agent can't use \`${tool}_all\` in this conversation`,
        });
      expect(plainReviewText({ text: shown(composed), names })).toBe(
        shown("mcp/payments_api/refund"),
      );
    }
  });

  test("a headline's row is rewritten only when it shows the tool, and stays within the row's width", () => {
    const names = namesOf("fs.default", `payments_api.${STAGING}`);
    // A shell command heads its review: it is the caller's own text.
    for (const command of [
      `${"x".repeat(40)} cat /srv/mcp/fs.default/readme.txt and more text here`,
      `${"y".repeat(52)} mcp/fs.default.bak/file`,
      "echo mcp/fs.default/exec is the tool",
    ]) {
      const shown = (tool: string) =>
        review({
          call: row(`$ ${command}`),
          description: "sends to fs.default/exec",
          tool,
          arguments: JSON.stringify({ command }, null, 2),
          coverage: "  (none)",
        });
      expect(
        plainReviewText({ text: shown("mcp/fs.default/exec"), names }),
      ).toBe(shown("mcp/fs/exec"));
    }

    // A long name cut on the row is cut again once it reads plainly.
    const name = `${"refund_".repeat(12)}payment`;
    const long = (tool: string, call: string) =>
      review({
        call,
        tool,
        arguments: '{\n  "id": 1\n}',
        coverage: "  (none)",
      });
    const plain = plainReviewText({
      text: long(
        `mcp/payments_api.${STAGING}/${name}`,
        row(`mcp/payments_api.${STAGING}/${name} {"id":1}`),
      ),
      names,
    });
    expect(plain).toBe(
      long(
        `mcp/payments_api/${name}`,
        `${`mcp/payments_api/${name}`.slice(0, 63)}…`,
      ),
    );
    expect([...(plain.split("\n")[1] ?? "")].length).toBe(14 + 64);

    // A name cut before its environment's key shows nothing to rewrite.
    const early = `mcp/${"p".repeat(70)}.default/get`;
    const cut = long(early, row(`${early} {"id":1}`));
    expect(
      plainReviewText({
        text: cut,
        names: namesOf(`${"p".repeat(70)}.default`),
      }),
    ).toBe(cut.replace(`Tool: ${early}`, `Tool: mcp/${"p".repeat(70)}/get`));
  });

  test("an environment's annotator reads by the name its policy declares", () => {
    const key = environmentKey(LAUNCH);
    const staging = environmentKey(STAGING);
    const names: ComposedNames = {
      identities: new Set(),
      annotators: new Set([`refund-check.${key}`, `pii.${staging}`]),
    };
    expect(plainAnnotatorName(`refund-check.${key}`)).toBe("refund-check");
    expect(plainAnnotatorName(`pii.${staging}`)).toBe("pii");
    // A name that ends in no environment's id is its author's own. `default`
    // is a word such a name can end in.
    expect(plainAnnotatorName("secrets.default")).toBe("secrets.default");
    expect(plainAnnotatorName("archestra.llm-annotator")).toBe(
      "archestra.llm-annotator",
    );
    // In a text of the runtime's, only a name the composed policy declares
    // reads without its key.
    expect(
      plainToolNames({
        text: `[appa] Not applied: the policy check \`refund-check.${key}\` gave no answer (timeout). A retry will not help until an administrator checks the configuration of \`refund-check.${key}\`. See \`other.${key}\`.`,
        names,
      }),
    ).toBe(
      `[appa] Not applied: the policy check \`refund-check\` gave no answer (timeout). A retry will not help until an administrator checks the configuration of \`refund-check\`. See \`other.${key}\`.`,
    );
    // The runtime names an annotator between backticks: a name between
    // double quotes is a recipient or a value of the call.
    expect(
      plainToolNames({
        text: `  - the readers do not include "pii.${staging}" and \`pii.${staging}\``,
        names,
      }),
    ).toBe(`  - the readers do not include "pii.${staging}" and \`pii\``);
  });

  test("with no composed names at hand, only an environment's id is taken for a key", () => {
    const key = environmentKey(LAUNCH);
    expect(plainToolName({ tool: `mcp/payments_api.${key}/refund` })).toBe(
      "mcp/payments_api/refund",
    );
    expect(plainToolName({ tool: `payments_api.${key}__refund` })).toBe(
      "payments_api__refund",
    );
    expect(plainToolName({ tool: "mcp/payments_api.default/refund" })).toBe(
      "mcp/payments_api.default/refund",
    );
    expect(plainToolName({ tool: "mcp/crm/search_records" })).toBe(
      "mcp/crm/search_records",
    );
  });

  test("a name the policy's author wrote that only looks composed is not read as composed", () => {
    // A host as an alias target is no server identity.
    expect(
      composedNames('[aliases.mcp]\ngithub = ["github.com", "git.internal"]\n'),
    ).toEqual(namesOf());
    expect(
      plainToolNames({
        text: "Read https://github.com/acme/repo first.",
        names: composedNames(
          '[aliases.mcp]\ngithub = ["github.com", "github.default"]\n',
        ),
      }),
    ).toBe("Read https://github.com/acme/repo first.");
    // The built-in environment's key ends no composed name: an alias target
    // and an annotator named `<something>.default` are the author's own,
    // beside an environment's composed names too.
    const key = environmentKey(LAUNCH);
    const annotator = '[[policy.annotator]]\nname = "secrets.default"\n';
    expect(composedNames(annotator)).toEqual(namesOf());
    expect(
      composedNames(
        `[aliases.mcp]\ngithub = ["github", "github.default"]\n\n${annotator}`,
      ),
    ).toEqual(namesOf());
    // Composition wrote both: the environment's server and its annotator.
    expect(
      composedNames(
        `[aliases.mcp]\ngithub = ["github", "github.default", "github.${key}"]\n\n${annotator}\n[[policy.annotator]]\nname = "secrets.${key}"\n`,
      ),
    ).toEqual({
      identities: new Set([`github.${key}`]),
      annotators: new Set([`secrets.${key}`]),
    });
    // What a call is ruled under is still every target the policy binds.
    expect(
      boundIdentities('[aliases.mcp]\ngithub = ["github.com", "github"]\n'),
    ).toEqual(new Set(["github.com"]));
  });

  test("the alias table reads the same from either spelling", () => {
    expect(serverAliases(`[aliases.mcp]\ngithub = ["github_prod"]\n`)).toEqual(
      new Map([["github", ["github_prod"]]]),
    );
    const identity = `github_prod.${environmentKey(LAUNCH)}`;
    const legacy = `[server_aliases]\ngithub = ["github_prod", "${identity}"]\n`;
    expect(serverAliases(legacy)).toEqual(
      new Map([["github", ["github_prod", identity]]]),
    );
    expect(boundIdentities(legacy)).toEqual(new Set([identity]));
    expect(serverAliases("[policy]\nversion = 2\n")).toEqual(new Map());
  });

  test("a composed name reaches what the policy binds it to: its alias's targets or itself, in every environment that is not told apart or in the one its key names", () => {
    expect(namespaceParts("payments_api")).toEqual({
      prefix: "payments_api",
      environmentKey: null,
    });
    const key = environmentKey(LAUNCH);
    expect(namespaceParts(`payments_api.${key}`)).toEqual({
      prefix: "payments_api",
      environmentKey: key,
    });
    const aliases = new Map([
      ["payments_eu", ["payments_ops"]],
      ["payments_api", ["payments_api", `payments_api.${key}`]],
    ]);
    expect(reachedBy({ aliases, namespace: "helpdesk" })).toEqual([
      { prefix: "helpdesk", environmentKey: null },
    ]);
    // A name the policy binds stands for its targets alone.
    expect(reachedBy({ aliases, namespace: "payments_eu" })).toEqual([
      { prefix: "payments_ops", environmentKey: null },
    ]);
    expect(reachedBy({ aliases, namespace: "payments_api" })).toEqual([
      { prefix: "payments_api", environmentKey: null },
      { prefix: "payments_api", environmentKey: key },
    ]);
    // A line that lists no server binds nothing: the name is its own server's.
    expect(
      reachedBy({ aliases: new Map([["notion", []]]), namespace: "notion" }),
    ).toEqual([{ prefix: "notion", environmentKey: null }]);
  });
});
