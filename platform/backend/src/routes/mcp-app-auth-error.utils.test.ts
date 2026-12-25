import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, test } from "vitest";
import { withAppFacingAuthErrorText } from "./mcp-app-auth-error.utils";

const REAUTH_URL =
  "http://localhost:3000/mcp/registry?reauth=cat_github&server=srv_1";

// The text the gateway writes for a model, as an agent's tool call gets it.
const MODEL_TEXT = [
  'Expired or invalid authentication for "GitHub".',
  "Your credentials (user: user_123) failed authentication. Please re-authenticate to continue using this tool.",
  REAUTH_URL,
  "IMPORTANT: You MUST display the URL above to the user.",
].join("\n\n");

function errorResult(archestraError: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: MODEL_TEXT }],
    isError: true,
    _meta: { archestraError },
    structuredContent: { archestraError },
  };
}

const expired = {
  type: "auth_expired",
  message: MODEL_TEXT,
  catalogId: "cat_github",
  catalogName: "GitHub",
  serverId: "srv_1",
  reauthUrl: REAUTH_URL,
};

describe("withAppFacingAuthErrorText", () => {
  test("shows the owner of expired credentials the chat card's line, with no model instructions", () => {
    const result = withAppFacingAuthErrorText(
      errorResult({ ...expired, credentialScope: "personal" }),
    );

    const text =
      'Expired / Invalid Authentication: Your personal credentials for "GitHub" have expired or are invalid. Re-authenticate to continue using this tool.';
    expect(result.content).toEqual([{ type: "text", text }]);
    expect(result.isError).toBe(true);
    // The host still finds the error and offers its button from these fields.
    for (const carrier of [result._meta, result.structuredContent]) {
      expect(carrier?.archestraError).toEqual({
        ...expired,
        credentialScope: "personal",
        message: text,
      });
    }
    expect(JSON.stringify(result)).not.toMatch(/IMPORTANT|user_123/);
  });

  test.for([
    {
      scope: "team",
      teamName: "Platform",
      owner: "The Platform team's credentials",
    },
    { scope: "team", teamName: null, owner: "Your team's credentials" },
    { scope: "org", teamName: null, owner: "The organization's credentials" },
    { scope: undefined, teamName: null, owner: "Your credentials" },
  ])(
    "names whose credentials expired: $owner",
    ({ scope, teamName, owner }) => {
      const result = withAppFacingAuthErrorText(
        errorResult({
          ...expired,
          credentialScope: scope,
          credentialTeamName: teamName,
        }),
      );

      expect(result.content).toEqual([
        {
          type: "text",
          text: `Expired / Invalid Authentication: ${owner} for "GitHub" have expired or are invalid. Re-authenticate to continue using this tool.`,
        },
      ]);
    },
  );

  test("tells a user of another person's connection who can re-authenticate", () => {
    const result = withAppFacingAuthErrorText(
      errorResult({
        type: "assigned_credential_unavailable",
        message: MODEL_TEXT,
        catalogId: "cat_github",
        catalogName: "GitHub",
      }),
    );

    expect(result.content).toEqual([
      {
        type: "text",
        text: 'Expired / Invalid Authentication: Credentials for "GitHub" have expired or are invalid. Ask the owner of this connection or an admin to re-authenticate.',
      },
    ]);
  });

  test("leaves other errors and successful results as they are", () => {
    const failed = errorResult({ type: "generic", message: "Tool timed out" });
    const succeeded: CallToolResult = {
      content: [{ type: "text", text: "3 items" }],
    };

    expect(withAppFacingAuthErrorText(failed)).toBe(failed);
    expect(withAppFacingAuthErrorText(succeeded)).toBe(succeeded);
  });
});
