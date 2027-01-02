import type { UIMessage } from "@ai-sdk/react";
import type { ArchestraToolShortName } from "@archestra/shared";
import { describe, expect, it } from "vitest";
import { collectPreviewedChanges } from "./previewed-policy-change";

const PREFIX = "archestra__";
const shortName = (name: string) =>
  name.startsWith(PREFIX)
    ? (name.slice(PREFIX.length) as ArchestraToolShortName)
    : null;

const FILE = { mcpServerId: "s1", expectedCommit: "c1", content: "x\ny\n" };
const DIFF = "--- a/mcp/s.toml\n+++ b/mcp/s.toml\n@@ -1 +1,2 @@\n x\n+y\n";

/** A result as the chat stores it: the model's text copy, no full texts. */
const stored = (value: unknown) => ({
  _meta: {},
  content: JSON.stringify(value),
});

function conversation(
  preview: { output: unknown; viaRunTool?: string },
  propose: { viaRunTool?: string } = {},
): UIMessage[] {
  const call = (
    id: string,
    tool: string,
    input: unknown,
    viaRunTool: string | undefined,
    output?: unknown,
  ) => ({
    type: `tool-${PREFIX}${viaRunTool ? "run_tool" : tool}`,
    toolCallId: id,
    state: output === undefined ? "approval-requested" : "output-available",
    input: viaRunTool ? { tool_name: viaRunTool, tool_args: input } : input,
    ...(output === undefined ? {} : { output }),
  });
  return [
    {
      id: "m1",
      role: "assistant",
      parts: [
        call(
          "preview-1",
          "preview_guardrails_server_rules_change",
          FILE,
          preview.viaRunTool,
          preview.output,
        ),
        call(
          "propose-1",
          "propose_guardrails_server_rules_change",
          { ...FILE, summary: "Allow y" },
          propose.viaRunTool,
        ),
      ],
    } as unknown as UIMessage,
  ];
}

const valid = stored({
  valid: true,
  path: "mcp/s.toml",
  diff: DIFF,
  mcpServer: { id: "s1", name: "S" },
});

describe("collectPreviewedChanges", () => {
  it("points a battery proposal at the preview of the same battery change for the same server, and no other", () => {
    const before = "include = []\n";
    const after = 'include = ["batteries/github/appa.toml"]\n';
    const output = stored({
      valid: true,
      path: "appa.toml",
      before,
      after,
      diff: '--- a/appa.toml\n+++ b/appa.toml\n@@ -1 +1 @@\n-include = []\n+include = ["batteries/github/appa.toml"]\n',
      mcpServer: { id: "s1", name: "S" },
    });
    const change = (
      id: string,
      tool: string,
      battery: unknown,
      out?: unknown,
    ) => ({
      type: `tool-${PREFIX}${tool}`,
      toolCallId: id,
      state: out === undefined ? "approval-requested" : "output-available",
      input: { mcpServerId: "s1", expectedCommit: "c1", battery },
      ...(out === undefined ? {} : { output: out }),
    });
    const attach = { name: "github", change: "attach" };
    const messages = [
      {
        id: "m1",
        role: "assistant",
        parts: [
          change(
            "preview-1",
            "preview_guardrails_server_rules_change",
            attach,
            output,
          ),
          change("propose-1", "propose_guardrails_server_rules_change", attach),
          change("propose-2", "propose_guardrails_server_rules_change", {
            name: "github",
            change: "detach",
          }),
          // The same battery change with another server added is another change.
          change("propose-3", "propose_guardrails_server_rules_change", {
            ...attach,
            others: [{ mcpServerId: "s2", change: "detach" }],
          }),
        ],
      } as unknown as UIMessage,
    ];
    const previewed = collectPreviewedChanges(messages, shortName);
    expect(previewed.get("propose-1")).toMatchObject({
      previewToolCallId: "preview-1",
      pendingApproval: true,
    });
    expect(previewed.has("propose-2")).toBe(false);
    expect(previewed.has("propose-3")).toBe(false);
  });

  it("points a proposal at the preview of the same file, called directly or through run_tool under either name", () => {
    expect(
      collectPreviewedChanges(conversation({ output: valid }), shortName).get(
        "propose-1",
      ),
    ).toMatchObject({
      previewToolCallId: "preview-1",
      output: valid,
      pendingApproval: true,
    });
    for (const name of [
      "propose_guardrails_server_rules_change",
      `${PREFIX}propose_guardrails_server_rules_change`,
    ])
      expect(
        collectPreviewedChanges(
          conversation(
            {
              output: valid,
              viaRunTool: "preview_guardrails_server_rules_change",
            },
            { viaRunTool: name },
          ),
          shortName,
        ).has("propose-1"),
      ).toBe(true);
  });

  it("marks pendingApproval false once a split proposal settles to an output", () => {
    const messages = conversation({ output: valid });
    const parts = messages[0].parts as unknown as Array<
      Record<string, unknown>
    >;
    parts.push({
      ...parts[1],
      state: "output-available",
      output: stored({ stage: "proposed", delivery: "pull_request" }),
    });
    expect(
      collectPreviewedChanges(messages, shortName).get("propose-1"),
    ).toMatchObject({
      previewToolCallId: "preview-1",
      pendingApproval: false,
    });
  });

  it("reads run_tool arguments sent as JSON text, as run_tool itself does", () => {
    const messages = conversation(
      { output: valid, viaRunTool: "preview_guardrails_server_rules_change" },
      { viaRunTool: "propose_guardrails_server_rules_change" },
    );
    for (const part of messages[0].parts as unknown as Array<{
      input: { tool_args: unknown };
    }>)
      part.input.tool_args = JSON.stringify(part.input.tool_args);
    expect(collectPreviewedChanges(messages, shortName).has("propose-1")).toBe(
      true,
    );
  });

  it("leaves a proposal unmatched when another file was previewed after its own", () => {
    const messages = conversation({ output: valid });
    const parts = messages[0].parts as unknown as Array<
      Record<string, unknown>
    >;
    // A second preview, of another file, between the first one and the proposal.
    parts.splice(1, 0, {
      ...parts[0],
      toolCallId: "preview-2",
      input: { ...FILE, content: "x\nz\n" },
      output: stored({
        valid: true,
        diff: "--- a/mcp/s.toml\n+++ b/mcp/s.toml\n@@ -1 +1,2 @@\n x\n+z\n",
        mcpServer: { id: "s1", name: "S" },
      }),
    });
    expect(collectPreviewedChanges(messages, shortName).size).toBe(0);
  });

  it("leaves a proposal unmatched when its preview put no diff on screen", () => {
    for (const output of [
      // An error text in place of a result.
      "The policy repository could not be read.",
      // A preview the validation refused.
      stored({
        valid: false,
        errors: ["unknown tool"],
        diff: DIFF,
        mcpServer: { id: "s1", name: "S" },
      }),
      // A diff that does not fit the file sent.
      stored({
        valid: true,
        diff: "--- a/f\n+++ b/f\n@@ -1 +1,2 @@\n other\n+y\n",
        mcpServer: { id: "s1", name: "S" },
      }),
    ])
      expect(
        collectPreviewedChanges(conversation({ output }), shortName).size,
      ).toBe(0);
  });

  describe("a save of the organization policy", () => {
    const edit = { oldText: "x", newText: "x\ny" };
    const output = stored({
      valid: true,
      delivery: "revision",
      before: "x\n",
      after: "x\ny\n",
      diff: "--- a/organization.appa.toml\n+++ b/organization.appa.toml\n@@ -1 +1,2 @@\n x\n+y\n",
    });
    const saved = (previewInput: unknown, saveInput: unknown) =>
      collectPreviewedChanges(
        [
          {
            id: "m1",
            role: "assistant",
            parts: [
              {
                type: `tool-${PREFIX}preview_guardrails_policy_change`,
                toolCallId: "preview-1",
                state: "output-available",
                input: previewInput,
                output,
              },
              {
                type: `tool-${PREFIX}update_guardrails_policy`,
                toolCallId: "save-1",
                state: "approval-requested",
                input: saveInput,
              },
            ],
          } as unknown as UIMessage,
        ],
        shortName,
      ).get("save-1");

    it("points at the preview of the same edits, however the model fills the field it does not use", () => {
      expect(
        saved(
          { expectedRevision: 3, edits: [edit] },
          {
            expectedRevision: 3,
            edits: [{ ...edit, replaceAll: null }],
            content: "",
            title: "Add y",
          },
        ),
      ).toMatchObject({
        previewToolCallId: "preview-1",
        pendingApproval: true,
      });
    });

    it.each([
      ["another edit", { edits: [{ ...edit, newText: "x\nz" }] }],
      ["every match", { edits: [{ ...edit, replaceAll: true }] }],
      ["another revision", { expectedRevision: 4 }],
      ["a full rewrite", { edits: [], content: "x\ny\n" }],
    ])("stays unmatched when it sends %s than the preview did", (_, change) => {
      const input = { expectedRevision: 3, edits: [edit] };
      expect(saved(input, { ...input, ...change })).toBeUndefined();
    });
  });
});
