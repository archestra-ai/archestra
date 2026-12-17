import { parse } from "smol-toml";
import { describe, expect, test } from "vitest";
import {
  commentedOutServerFile,
  deletionNote,
  guardrailsDeletionOf,
  lastDeletionOf,
  namesServerGuardrails,
  serverFileHoldsRules,
  withGuardrailsDeletion,
  withRequester,
  withServerGuardrailsCommentedOut,
  withServerGuardrailsRestored,
} from "./policy-text";

/** A root every server shares, with payments_api's guardrails among the rest. */
const ROOT = `include = ["bundled:archestra@1", "mcp/payments_api.toml"]

[aliases.mcp]
archestra = ["archestra"]
payments = ["payments_api", "helpdesk"]
billing = ["payments_api"]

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
excludes = [
  "helpdesk__read_ticket",
  "payments_api__refund_payment",
]

[[policy.annotator]]
name = "payments_api.refund-check"
builtin = "archestra"
`;

const NOTE = deletionNote({
  name: "payments_api",
  actor: { name: "Ada Admin", email: "ada@example.com" },
  at: new Date("2026-11-23T21:40:21.734Z"),
});

type Document = {
  include: string[];
  aliases: { mcp: Record<string, string[]> };
  policy: {
    deployment: { confined_results: string[] };
    tool: Array<Record<string, unknown>>;
    annotator: Array<{ name: string }>;
  };
};

describe("a deleted server's guardrails", () => {
  test("the note says who deleted the server and when, to the minute in UTC", () => {
    expect(NOTE).toBe(
      "payments_api was deleted by Ada Admin (ada@example.com) on 2026-11-23 at 21:40 UTC",
    );
    expect(
      deletionNote({
        name: "Payments\nAPI",
        actor: { name: null, email: "ada@example.com" },
        at: new Date("2026-01-02T03:04:05Z"),
      }),
    ).toBe(
      "Payments API was deleted by ada@example.com on 2026-01-02 at 03:04 UTC",
    );
  });

  test("its rules are commented out whole, its names left out of every list, and a list only it filled goes with its key", () => {
    const after = withServerGuardrailsCommentedOut({
      content: ROOT,
      prefix: "payments_api",
      note: NOTE,
    });
    expect(after).not.toBeNull();
    const text = after as string;
    const document = parse(text) as unknown as Document;
    // Nothing of payments_api's governs any more, nor holds its name.
    expect(
      namesServerGuardrails({ content: text, prefix: "payments_api" }),
    ).toBe(false);
    expect(document.policy.tool.map((rule) => rule.name)).toEqual([
      "read_ticket",
      "helpdesk__close_ticket",
    ]);
    expect(document.policy.tool[1]?.excludes).toEqual([
      "helpdesk__read_ticket",
    ]);
    expect(document.aliases.mcp).toEqual({
      archestra: ["archestra"],
      payments: ["helpdesk"],
    });
    expect(document.policy.deployment.confined_results).toEqual([
      "helpdesk__read_ticket",
    ]);
    // The include of its own file stays, as does the annotator the root declares.
    expect(document.include).toEqual([
      "bundled:archestra@1",
      "mcp/payments_api.toml",
    ]);
    expect(document.policy.annotator).toEqual([
      { name: "payments_api.refund-check", builtin: "archestra" },
    ]);
    // Each part sits under the note, readable as it was.
    expect(text).toContain(`# Refunds need a trusted caller.
# ${NOTE}; commented out:
# [[policy.tool]]
# name = "payments_api__refund_payment"
# requires = { trust = "trusted" }
# annotator = "payments_api.refund-check" # payments_api__refund_payment's own check
`);
    expect(text).toContain(`# ${NOTE}; commented out:
# [[policy.tool]]
# name = "payments_api__close_account"
#
# [policy.tool.requires]
# trust = "trusted"
`);
    expect(text).toContain(`# ${NOTE}; left out of the next line:
payments = ["helpdesk"]
# was: payments = ["payments_api", "helpdesk"]
# ${NOTE}; commented out:
# billing = ["payments_api"]
`);
    expect(text).toContain(`excludes = [
  "helpdesk__read_ticket",
  # ${NOTE}; commented out:
  # "payments_api__refund_payment",
]`);
    // The comment that opened the next rule stays apart from the part above it.
    expect(text).toContain(`# delta = {}

# A bare name governs every server's read_ticket already.
[[policy.tool]]
name = "read_ticket"`);
    // Another server's guardrails are untouched.
    expect(
      withServerGuardrailsCommentedOut({
        content: text,
        prefix: "payments_api",
        note: NOTE,
      }),
    ).toBe(text);
  });

  test("a restored server gets back what its deletion commented out, and nothing else", () => {
    const deleted = withServerGuardrailsCommentedOut({
      content: ROOT,
      prefix: "payments_api",
      note: NOTE,
    }) as string;
    const stamp = lastDeletionOf({
      contents: [deleted],
      label: "payments_api",
    });
    expect(stamp).toBe("2026-11-23T21:40");
    expect(
      lastDeletionOf({ contents: [deleted], label: "helpdesk" }),
    ).toBeNull();
    const restored = withServerGuardrailsRestored({
      content: deleted,
      label: "payments_api",
      deleted: stamp as string,
    });
    expect(restored).not.toBeNull();
    expect(parse(restored as string)).toEqual(parse(ROOT));
    // Only the blank line kept between a part and the comment after it remains.
    expect(restored).toBe(
      ROOT.replace("delta = {}\n# A bare name", "delta = {}\n\n# A bare name"),
    );
    // Another server's restore finds none of it.
    expect(
      withServerGuardrailsRestored({
        content: deleted,
        label: "helpdesk",
        deleted: stamp as string,
      }),
    ).toBe(deleted);
  });

  test("only the server's last deletion comes back, and a line changed since stops the restore", () => {
    const first = withServerGuardrailsCommentedOut({
      content: `[aliases.mcp]\npayments = ["payments_api", "helpdesk"]\n\n[[policy.tool]]\nname = "payments_api__refund_payment"\ndelta = {}\n`,
      prefix: "payments_api",
      note: deletionNote({
        name: "payments_api",
        actor: { name: "Ada", email: "ada@example.com" },
        at: new Date("2026-11-20T08:00:00Z"),
      }),
    }) as string;
    // A server of the same name came, got a rule of its own, and went.
    const second = withServerGuardrailsCommentedOut({
      content: `${first}\n[[policy.tool]]\nname = "payments_api__close_account"\ndelta = {}\n`,
      prefix: "payments_api",
      note: NOTE,
    }) as string;
    const stamp = lastDeletionOf({ contents: [second], label: "payments_api" });
    expect(stamp).toBe("2026-11-23T21:40");
    const restored = withServerGuardrailsRestored({
      content: second,
      label: "payments_api",
      deleted: stamp as string,
    }) as string;
    expect(
      (parse(restored) as unknown as Document).policy.tool.map(
        (rule) => rule.name,
      ),
    ).toEqual(["payments_api__close_account"]);
    expect(restored).toContain('# name = "payments_api__refund_payment"');

    // Someone added a server to the line the deletion left: taking it back
    // would drop theirs, so nothing is restored.
    const edited = first.replace(
      'payments = ["helpdesk"]',
      'payments = ["helpdesk", "crm"]',
    );
    expect(
      withServerGuardrailsRestored({
        content: edited,
        label: "payments_api",
        deleted: "2026-11-20T08:00",
      }),
    ).toBeNull();
  });

  test("a document with nothing of the server's stays as it is; one the edit cannot follow is refused", () => {
    expect(
      withServerGuardrailsCommentedOut({
        content: ROOT,
        prefix: "crm",
        note: NOTE,
      }),
    ).toBe(ROOT);
    // Rules written as an inline array have no headers to comment out.
    expect(
      withServerGuardrailsCommentedOut({
        content: `[policy]\ntool = [{ name = "payments_api__refund_payment", delta = {} }]\n`,
        prefix: "payments_api",
        note: NOTE,
      }),
    ).toBeNull();
  });

  test("its own rules file keeps the version every included file starts with, its rules and annotators commented out: it holds nothing, then comes back as it was", () => {
    const file = `[policy]\nversion = 2\n\n[policy.deployment]\nconfined_results = ["payments_api__export_ledger"]\n\n# payments_api's own rules.\n[[policy.tool]]\nname = "payments_api__refund_payment"\nannotator = "payments_api.refund-check"\n\n[policy.tool.requires]\ntrust = "trusted"\n\n[[policy.annotator]]\nname = "payments_api.refund-check"\nbuiltin = "archestra"\n`;
    const out = commentedOutServerFile({
      content: file,
      prefix: "payments_api",
      note: NOTE,
    });
    expect(out).toBe(
      `[policy]\nversion = 2\n\n[policy.deployment]\n# ${NOTE}; commented out:\n# confined_results = ["payments_api__export_ledger"]\n\n# payments_api's own rules.\n# ${NOTE}; commented out:\n# [[policy.tool]]\n# name = "payments_api__refund_payment"\n# annotator = "payments_api.refund-check"\n#\n# [policy.tool.requires]\n# trust = "trusted"\n\n# ${NOTE}; commented out:\n# [[policy.annotator]]\n# name = "payments_api.refund-check"\n# builtin = "archestra"\n`,
    );
    expect(serverFileHoldsRules(file)).toBe(true);
    expect(serverFileHoldsRules(out as string)).toBe(false);
    expect(serverFileHoldsRules("")).toBe(false);
    // In a document every server shares, an annotator stays: rules there
    // may route other servers' tools to it.
    expect(
      withServerGuardrailsCommentedOut({
        content: file,
        prefix: "payments_api",
        note: NOTE,
      }),
    ).toContain('\n[[policy.annotator]]\nname = "payments_api.refund-check"');
    const stamp = lastDeletionOf({
      contents: [out as string],
      label: "payments_api",
    });
    expect(stamp).toBe("2026-11-23T21:40");
    expect(
      withServerGuardrailsRestored({
        content: out as string,
        label: "payments_api",
        deleted: stamp as string,
      }),
    ).toBe(file);
  });

  test("the commit trailers name what is commented out and the note, or the deletion a restore takes back", () => {
    const message = withGuardrailsDeletion(
      withRequester("Guardrails of payments_api, deleted", "ada@example.com"),
      {
        kind: "comment-out",
        names: ["payments_api.launch", "payments_api"],
        note: NOTE,
      },
    );
    expect(message).toBe(
      `Guardrails of payments_api, deleted\n\nRequested-by: ada@example.com\nComments-out-guardrails: payments_api.launch payments_api\nDeletion-note: ${NOTE}`,
    );
    expect(guardrailsDeletionOf(message)).toEqual({
      kind: "comment-out",
      names: ["payments_api.launch", "payments_api"],
      note: NOTE,
    });
    const restore = {
      kind: "restore" as const,
      prefix: "payments_api",
      deleted: "2026-11-23T21:40",
      label: "Payments API in Launch",
    };
    const back = withGuardrailsDeletion(
      "Guardrails of payments_api, restored",
      restore,
    );
    expect(back).toContain(
      "\n\nRestores-guardrails: payments_api 2026-11-23T21:40 Payments API in Launch",
    );
    expect(guardrailsDeletionOf(back)).toEqual(restore);
    // Two changes, or a comment-out without its note, name none.
    expect(
      guardrailsDeletionOf(
        `${message}\nRestores-guardrails: payments_api 2026-11-23T21:40 payments_api`,
      ),
    ).toBeNull();
    expect(
      guardrailsDeletionOf("x\n\nComments-out-guardrails: payments_api"),
    ).toBeNull();
    expect(guardrailsDeletionOf(undefined)).toBeNull();
  });

  test("the commit trailer of a deletion that deletes the rules names what goes, with no note", () => {
    const message = withGuardrailsDeletion(
      withRequester(
        "Delete the Guardrails of payments_api, deleted",
        "ada@example.com",
      ),
      { kind: "remove", names: ["payments_api.launch", "payments_api"] },
    );
    expect(message).toBe(
      "Delete the Guardrails of payments_api, deleted\n\nRequested-by: ada@example.com\nRemoves-guardrails: payments_api.launch payments_api",
    );
    expect(guardrailsDeletionOf(message)).toEqual({
      kind: "remove",
      names: ["payments_api.launch", "payments_api"],
    });
    // A note belongs to a comment-out alone.
    expect(
      guardrailsDeletionOf(`${message}\nDeletion-note: ${NOTE}`),
    ).toBeNull();
  });

  test("the commit trailer of a deletion in a named environment names its folder's rules, with the names outside it or alone", () => {
    const environment = { key: "3f0c1d5e-launch", prefix: "payments_api" };
    const both = withGuardrailsDeletion(
      withRequester("Delete the Guardrails of payments_api", "ada@example.com"),
      { kind: "remove", names: ["payments_api.3f0c1d5e-launch"], environment },
    );
    expect(both).toBe(
      "Delete the Guardrails of payments_api\n\nRequested-by: ada@example.com\nRemoves-guardrails: payments_api.3f0c1d5e-launch\nRemoves-environment-guardrails: 3f0c1d5e-launch payments_api",
    );
    expect(guardrailsDeletionOf(both)).toEqual({
      kind: "remove",
      names: ["payments_api.3f0c1d5e-launch"],
      environment,
    });
    const alone = withGuardrailsDeletion(
      "Delete the Guardrails of payments_api",
      { kind: "remove", names: [], environment },
    );
    expect(alone).toBe(
      "Delete the Guardrails of payments_api\n\nRemoves-environment-guardrails: 3f0c1d5e-launch payments_api",
    );
    expect(guardrailsDeletionOf(alone)).toEqual({
      kind: "remove",
      names: [],
      environment,
    });
    // Two environments, a note, or another kind of change beside it name none.
    expect(
      guardrailsDeletionOf(
        `${alone}\nRemoves-environment-guardrails: other payments_api`,
      ),
    ).toBeNull();
    expect(guardrailsDeletionOf(`${alone}\nDeletion-note: ${NOTE}`)).toBeNull();
    expect(
      guardrailsDeletionOf(
        `${alone}\nRestores-guardrails: payments_api 2026-11-23T21:40 payments_api`,
      ),
    ).toBeNull();
  });

  test("a server in a named environment takes its own names along in one pass, each part once under a note that names its environment, and comes back by that note", () => {
    const note = deletionNote({
      name: "payments_api",
      environment: "Launch",
      actor: { name: "Ada Admin", email: "ada@example.com" },
      at: new Date("2026-11-23T21:40:21.734Z"),
    });
    expect(note).toBe(
      "payments_api in Launch was deleted by Ada Admin (ada@example.com) on 2026-11-23 at 21:40 UTC",
    );
    const policy = `[aliases.mcp]
payments_old = ["payments_api.launch", "payments_api"]
github = ["payments_api", "github_prod"]

[policy]
version = 2

[[policy.tool]]
name = "payments_api.launch__refund_payment"
requires = { attention = ["blocked"] }

[[policy.tool]]
name = "payments_api__refund_payment"
delta = {}

[[policy.tool]]
name = "payments_old__get_invoice"
delta = {}
`;
    // Its identity, its prefix once no other server carries it, and the name
    // an alias bound to it alone.
    const names = ["payments_api.launch", "payments_api", "payments_old"];
    const deleted = withServerGuardrailsCommentedOut({
      content: policy,
      prefix: names,
      note,
    }) as string;
    const document = parse(deleted) as unknown as Document;
    expect(document.policy.tool ?? []).toEqual([]);
    expect(document.aliases.mcp).toEqual({ github: ["github_prod"] });
    // One note for each part: no line is rewritten twice.
    expect(deleted.match(/left out of the next line:/g)).toHaveLength(1);
    expect(deleted).toContain(
      `# ${note}; commented out:\n# payments_old = ["payments_api.launch", "payments_api"]\n# ${note}; left out of the next line:\ngithub = ["github_prod"]\n# was: github = ["payments_api", "github_prod"]\n`,
    );
    const label = "payments_api in Launch";
    const stamp = lastDeletionOf({ contents: [deleted], label });
    // A server of the same name in another environment is another server.
    expect(
      lastDeletionOf({ contents: [deleted], label: "payments_api" }),
    ).toBeNull();
    expect(
      withServerGuardrailsRestored({
        content: deleted,
        label,
        deleted: stamp as string,
      }),
    ).toBe(policy);
  });
});
