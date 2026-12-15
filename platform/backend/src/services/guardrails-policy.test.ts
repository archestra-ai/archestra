import { replayOpenappaPolicy } from "@archestra/openappa-rs";
import {
  TOOL_ASK_USER_SHORT_NAME,
  TOOL_RUN_COMMAND_SHORT_NAME,
  TOOL_TODO_WRITE_SHORT_NAME,
} from "@archestra/shared";
import { parse, stringify } from "smol-toml";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import config from "@/config";
import { openappaDeclarations } from "@/openappa/declarations";
import {
  withHostClientCodingAliases,
  withHostClientToolRules,
} from "@/openappa/host-tool-rules";
import { afterEach, describe, expect, test } from "@/test";
import {
  guardrailsPolicyService,
  initialPolicy,
  UNDECLARED_TOOL_ANNOTATOR,
} from "./guardrails-policy";

describe("initialPolicy", () => {
  const fullWhiteLabeling = config.enterpriseFeatures.fullWhiteLabeling;
  const openappaEnabled = config.openappa.enabled;
  afterEach(() => {
    config.openappa.enabled = openappaEnabled;
    config.enterpriseFeatures.fullWhiteLabeling = fullWhiteLabeling;
    archestraMcpBranding.syncFromOrganization(null);
  });

  test("human review covers trust and audience gaps and every attention mark but blocked", async () => {
    const document = parse(initialPolicy());
    const policy = document.policy as ReturnType<typeof parse>;
    const externals = document.externals as ReturnType<typeof parse>;
    const authorities = externals.authorities as ReturnType<typeof parse>;
    expect(authorities["human-approval"]).toEqual({ builtin: "hitl" });

    // Replay asks no person; it answers every authority in process. The
    // shipped authority's permissions are enforced by the real engine.
    const content = stringify({
      policy: {
        version: 2,
        authority: policy.authority,
        tool: [
          {
            name: "test__read",
            delta: { trust: "suspicious", audience: ["isolated-reader"] },
          },
          { name: "test__trusted", delta: {}, requires: { trust: "trusted" } },
          {
            name: "test__public",
            delta: {},
            requires: { audience: { contains: ["public"] } },
          },
          {
            name: "test__review",
            delta: {},
            requires: { attention: ["human-approval"] },
          },
          {
            name: "test__custom_review",
            delta: {},
            requires: { attention: ["custom-review"] },
          },
          {
            name: "test__blocked",
            delta: {},
            requires: { attention: ["blocked"] },
          },
        ],
      },
      externals: { authorities: { "human-approval": { builtin: "approve" } } },
    });
    const result = JSON.parse(
      await replayOpenappaPolicy(
        JSON.stringify({
          content,
          files: [
            ...["trusted", "public", "custom_review"].map((tool) => ({
              path: `${tool}.appa`,
              content: `mcp/test/read {}\nexpect allow\nmcp/test/${tool} {}\nexpect authority human-approval\n`,
            })),
            {
              path: "human-approval.appa",
              content:
                "mcp/test/review {}\nexpect authority human-approval\nmcp/test/review {}\nexpect authority human-approval\n",
            },
            {
              path: "blocked.appa",
              content: "mcp/test/blocked {}\nexpect deny\n",
            },
          ],
        }),
      ),
    );
    expect(result.files).toHaveLength(5);
    for (const file of result.files)
      expect(file, JSON.stringify(file)).toMatchObject({ status: "passed" });

    const humanPolicy = parse(content);
    humanPolicy.externals = { authorities };
    const humanResult = JSON.parse(
      await replayOpenappaPolicy(
        JSON.stringify({
          content: stringify(humanPolicy),
          files: [
            {
              path: "no-review.appa",
              content: "mcp/test/trusted {}\nexpect allow\n",
            },
            {
              path: "human-review.appa",
              content: "mcp/test/review {}\nexpect authority human-approval\n",
            },
          ],
        }),
      ),
    );
    expect(
      humanResult.files[0],
      JSON.stringify(humanResult.files[0]),
    ).toMatchObject({ status: "passed" });
    expect(
      humanResult.files[1],
      JSON.stringify(humanResult.files[1]),
    ).toMatchObject({
      // The shipped human-approval binding is answered in process too, as appa replay does.
      status: "passed",
      steps: [{ status: "passed", actual: "authority human-approval" }],
    });
  });

  test("the docs servers' tools keep an empty label and are not left to the model that labels unnamed tools", () => {
    const { policy } = parse(initialPolicy()) as unknown as {
      policy: { tool: Array<{ name: string; annotator?: string }> };
    };
    // The runtime picks the first rule that matches a call.
    const rule = (tool: string) =>
      policy.tool.find((r) => r.name === tool || r.name === "*");
    for (const tool of [
      "archestra_docs__list_docs",
      "archestra_docs__read_doc",
      "archestra_docs__search_docs",
      "openappa_docs__list_docs",
      "openappa_docs__read_doc",
      "openappa_docs__search_docs",
    ])
      expect(rule(tool)).toEqual({ name: tool, delta: {} });
    // The same for the tool that installs and signs in Cursor's CLI.
    expect(rule("host/archestra/CursorWebSetup")).toEqual({
      name: "host/archestra/CursorWebSetup",
      delta: {},
    });
  });

  test("with no named environment the starting policy is composed exactly as written, and an environment starts with nothing of its own", async ({
    makeOrganization,
  }) => {
    config.openappa.enabled = true;
    const organizationId = (await makeOrganization()).id;
    // The policy is the built-in environment's: its servers are ruled under
    // their plain names, so composition adds nothing to it.
    const lowered = await guardrailsPolicyService.lowered({
      organizationId,
      root: initialPolicy(),
    });
    expect(lowered.content).toBe(initialPolicy());
    expect(lowered.keys).toEqual([]);
    expect(
      await guardrailsPolicyService.getLevel({
        organizationId,
        environment: "2f0e0a52-52b4-4d55-9d0c-6c1d2a3b4c5d",
      }),
    ).toMatchObject({ revision: 0, content: "" });
  });

  test.each([
    ["the default branding", null],
    ["a white-labeled deployment", "Acme Hub"],
  ])(
    "under %s, run_command goes to the archestra annotator, control tools carry no label, and other tools go to the default model",
    (_, appName) => {
      config.enterpriseFeatures.fullWhiteLabeling = appName !== null;
      archestraMcpBranding.syncFromOrganization({ appName, iconLogo: null });

      const { policy } = parse(initialPolicy()) as unknown as {
        policy: {
          annotator: Array<{ name: string; builtin?: string }>;
          tool: Array<{
            name: string;
            annotator?: string;
            delta?: Record<string, unknown>;
            requires?: Record<string, unknown>;
          }>;
        };
      };
      // The runtime picks the first rule that matches a call.
      const rule = (tool: string) =>
        policy.tool.find((r) => r.name === tool || r.name === "*");
      const governing = (tool: string) =>
        policy.annotator.find((a) => a.name === rule(tool)?.annotator);

      expect(
        governing(
          archestraMcpBranding.getToolName(TOOL_RUN_COMMAND_SHORT_NAME),
        ),
      ).toEqual(expect.objectContaining({ builtin: "archestra" }));
      expect(
        rule(archestraMcpBranding.getToolName(TOOL_ASK_USER_SHORT_NAME)),
      ).toEqual({
        name: archestraMcpBranding.getToolName(TOOL_ASK_USER_SHORT_NAME),
        delta: {},
      });
      expect(rule("host/archestra/mcp__ccd_turn__wrap_up")).toEqual({
        name: "host/archestra/mcp__ccd_turn__wrap_up",
        delta: {},
      });
      expect(rule("host/archestra/mcp__ccd_turn__update_plan")).toEqual({
        name: "host/archestra/mcp__ccd_turn__update_plan",
        delta: {},
      });
      expect(
        governing(archestraMcpBranding.getToolName(TOOL_TODO_WRITE_SHORT_NAME)),
      ).toEqual(
        expect.objectContaining({
          name: UNDECLARED_TOOL_ANNOTATOR,
          builtin: "archestra",
          // The model may narrow who reads the result, never ask a person.
          audiences: ["self", "internal"],
          marks: [],
        }),
      );
    },
  );

  test("the claude-code battery's model annotators answer through the archestra builtin under the battery's own mandate", async () => {
    const battery = (await openappaDeclarations.bundledBatteries()).find(
      ({ name }) => name === "claude-code",
    );
    const annotators = (document: string) =>
      ((parse(document).policy as { annotator?: Record<string, unknown>[] })
        .annotator ?? []) as Array<{ name: string; builtin?: string }>;
    const root = annotators(initialPolicy());
    const modelled = annotators(battery?.base ?? "").filter(
      ({ builtin }) => builtin !== undefined,
    );

    expect(modelled.length).toBeGreaterThan(0);
    for (const declared of modelled)
      expect(root.find(({ name }) => name === declared.name)).toEqual({
        ...declared,
        builtin: "archestra",
      });
    // Offline replay and a deployment without a local model process both
    // refuse any other model builtin.
    expect(
      root.flatMap(({ builtin }) =>
        builtin === undefined || builtin === "archestra" ? [] : [builtin],
      ),
    ).toEqual([]);
  });

  test("already carries every composition-time host client coding alias and session-local built-in rule", async () => {
    const batteries = (await openappaDeclarations.bundledBatteries())
      .filter(({ name }) => name === "coding" || name === "claude-code")
      .map(({ name, base }) => ({ name, policy: base }));
    const shipped = initialPolicy();

    expect(withHostClientCodingAliases({ root: shipped, batteries })).toBe(
      shipped,
    );
    expect(withHostClientToolRules({ root: shipped, batteries })).toBe(shipped);
  });
});
