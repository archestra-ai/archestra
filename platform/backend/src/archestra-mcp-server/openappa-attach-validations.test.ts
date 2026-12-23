import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import config from "@/config";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaPolicyTestsModel from "@/models/openappa-policy-tests";
import ToolModel from "@/models/tool";
import {
  guardrailsPolicyService,
  initialPolicy,
} from "@/services/guardrails-policy";
import { beforeEach, describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

const BATTERY = "batteries/microsoft-learn/appa.toml";
const PATH = "traces/docs-microsoft-learn.appa";
/** Text from Microsoft Learn may carry instructions: what follows is not trusted. */
const VALIDATION = {
  path: PATH,
  content: `# What Microsoft Learn returns is not trusted
appa/do_something {
  requires: {"trust": "trusted"}
}
expect allow
mcp/docs/microsoft_docs_search {
  query: "storage accounts"
}
expect allow
appa/do_something {
  requires: {"trust": "trusted"}
}
expect authority human-approval
`,
};

let context: ArchestraContext;
let organizationId: string;
let userId: string;

beforeEach(
  async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    seedAndAssignArchestraTools,
  }) => {
    config.openappa.enabled = true;
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const agent = await makeAgent({ organizationId: org.id });
    await seedAndAssignArchestraTools(agent.id);
    organizationId = org.id;
    userId = user.id;
    context = {
      agent: { id: agent.id, name: agent.name },
      organizationId,
      userId,
    };
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "docs",
        serverType: "remote",
        serverUrl: "https://docs.example.com/mcp",
        scope: "org",
      },
      { organizationId, authorId: userId },
    );
    await ToolModel.createToolIfNotExists({
      name: "docs__microsoft_docs_search",
      description: "search",
      parameters: {},
      catalogId: catalog.id,
    });
    await guardrailsPolicyService.update({
      organizationId,
      userId,
      content: initialPolicy(),
      expectedRevision: 0,
    });
  },
);

/** The starter policy with the battery attached to the `docs` server. */
function attached(): string {
  return including(BATTERY).replace(
    "[aliases.mcp]\n",
    '[aliases.mcp]\nmicrosoft-learn = ["docs"]\n',
  );
}

function including(entry: string): string {
  return initialPolicy().replace(
    /^include = \[/m,
    `include = [\n  "${entry}",`,
  );
}

async function call(tool: string, args: Record<string, unknown>) {
  return executeArchestraTool(`archestra__${tool}`, args, context);
}

function preview(content: string, more: Record<string, unknown> = {}) {
  return guardrailsPolicyService.get(organizationId).then(({ revision }) =>
    call("preview_guardrails_policy_change", {
      content,
      expectedRevision: revision,
      ...more,
    }),
  );
}

function publish(content: string, more: Record<string, unknown> = {}) {
  return guardrailsPolicyService.get(organizationId).then(({ revision }) =>
    call("update_guardrails_policy", {
      content,
      expectedRevision: revision,
      title: "Protect the docs server",
      summary: "Attach Microsoft Learn",
      ...more,
    }),
  );
}

function shown(result: CallToolResult): Record<string, unknown> {
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return result.structuredContent as Record<string, unknown>;
}

function refusal(result: CallToolResult): string {
  expect(result.isError).toBe(true);
  const [block] = result.content;
  return block?.type === "text" ? block.text : "";
}

async function savedPaths(): Promise<string[]> {
  const suite = await OpenAppaPolicyTestsModel.find(organizationId);
  return (suite?.files ?? []).map((file) => file.path);
}

describe("validations of attached batteries", () => {
  test("a change that attaches a battery asks for a validation of that server, then saves it with the policy and runs it", async () => {
    const asked = shown(await preview(attached()));
    expect(asked).toMatchObject({
      stage: "preview",
      valid: true,
      needsValidation: [
        {
          battery: "microsoft-learn",
          server: "docs",
          path: PATH,
          rules: expect.arrayContaining([
            expect.objectContaining({
              name: "mcp/docs/microsoft_docs_search",
              delta: { trust: "suspicious" },
            }),
          ]),
        },
      ],
      instruction: expect.stringContaining("do not ask for approval yet"),
    });
    // Published anyway, it is refused by name and nothing is saved.
    const refused = refusal(await publish(attached()));
    expect(refused).toContain("the microsoft-learn battery on docs");
    expect(refused).toContain(PATH);
    expect(await guardrailsPolicyService.get(organizationId)).toMatchObject({
      revision: 1,
    });

    const written = shown(
      await preview(attached(), { validationFiles: [VALIDATION] }),
    );
    expect(written).not.toHaveProperty("needsValidation");
    expect(written).toMatchObject({
      validationFiles: [VALIDATION],
      validations: [{ path: PATH, status: "passed" }],
      instruction: expect.stringContaining("ask the user to approve"),
    });
    // A preview saves neither.
    expect(await savedPaths()).toEqual([]);

    const saved = shown(
      await publish(attached(), { validationFiles: [VALIDATION] }),
    );
    expect(saved).toMatchObject({
      delivery: "revision",
      revision: 2,
      run: { policyRevision: 2, files: [{ path: PATH, status: "passed" }] },
    });
    expect(await savedPaths()).toEqual([PATH]);

    // The server is covered now: a later change asks for nothing.
    expect(
      shown(await preview(`# Reviewed.\n${attached()}`)),
    ).not.toHaveProperty("needsValidation");
  });

  test("detaching the battery takes its validation out in the same change, and leaves the others", async () => {
    const other = {
      path: "traces/other.appa",
      content:
        'appa/do_something {\n  requires: {"trust": "trusted"}\n}\nexpect allow\n',
    };
    shown(await publish(attached(), { validationFiles: [VALIDATION, other] }));

    const detached = shown(await preview(initialPolicy()));
    expect(detached).toMatchObject({
      removedValidations: [PATH],
      validations: [{ path: other.path, status: "passed" }],
    });
    expect(await savedPaths()).toHaveLength(2);
    expect(shown(await publish(initialPolicy()))).toMatchObject({
      revision: 3,
      removedValidations: [PATH],
    });
    expect(await savedPaths()).toEqual([other.path]);
  });

  test("a saved validation that no longer checks the battery keeps its name: the new one takes the next, and both go when the battery is detached", async () => {
    const older = {
      path: PATH,
      content:
        'appa/do_something {\n  requires: {"trust": "trusted"}\n}\nexpect allow\n',
    };
    shown(
      await publish(`# Reviewed.\n${initialPolicy()}`, {
        validationFiles: [older],
      }),
    );
    const next = PATH.replace(".appa", "-2.appa");
    expect(shown(await preview(attached()))).toMatchObject({
      needsValidation: [{ server: "docs", path: next }],
    });
    expect(refusal(await publish(attached()))).toContain(next);
    shown(
      await publish(attached(), {
        validationFiles: [{ ...VALIDATION, path: next }],
      }),
    );
    expect((await savedPaths()).sort()).toEqual([next, PATH]);
    expect(shown(await publish(initialPolicy()))).toMatchObject({
      removedValidations: expect.arrayContaining([PATH, next]),
    });
    expect(await savedPaths()).toEqual([]);
  });

  test("an organization-wide battery, a server that is not connected and an unrelated change ask for no validation", async () => {
    for (const content of [
      including("batteries/jev/appa.toml"),
      attached().replace('["docs"]', '["elsewhere"]'),
      `# Reviewed.\n${initialPolicy()}`,
    ])
      expect(shown(await preview(content))).not.toHaveProperty(
        "needsValidation",
      );
  });

  test("a validation that is saved already, sits outside the directory or does not parse is refused before anything is saved", async () => {
    shown(await publish(attached(), { validationFiles: [VALIDATION] }));
    const next = `# Reviewed.\n${attached()}`;
    for (const [file, reason] of [
      [VALIDATION, "is already saved"],
      [{ ...VALIDATION, path: "elsewhere/docs.appa" }, "directly in traces"],
      [
        { path: "traces/broken.appa", content: "mcp/docs/search {" },
        "traces/broken.appa",
      ],
    ] as const) {
      const args = { validationFiles: [file] };
      expect(refusal(await preview(next, args))).toContain(reason);
      expect(refusal(await publish(next, args))).toContain(reason);
    }
    const { revision } = await guardrailsPolicyService.get(organizationId);
    expect(revision).toBe(2);
    expect(await savedPaths()).toEqual([PATH]);
  });
});
