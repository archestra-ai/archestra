import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, test, vi } from "vitest";
import type { McpElicitationHandler } from "./mcp-elicitation";
import {
  callToolWithStatelessElicitation,
  isMissingElicitationCapability,
} from "./mcp-stateless-elicitation";

/** Google's refusal of a call that needs a confirmation. */
const refusal = {
  jsonrpc: "2.0",
  id: 3,
  error: {
    code: -32021,
    message:
      "Action could not be completed. This action requires user confirmation, which this client does not support.",
    data: { requiredCapabilities: { elicitation: { form: {} } } },
  },
};

const approvalRequest = {
  method: "elicitation/create",
  params: {
    mode: "form",
    message: "Add a sheet to **Budget**?",
    requestedSchema: {
      type: "object",
      required: ["approval_choice"],
      properties: {
        approval_choice: {
          type: "string",
          title: "Allow this action?",
          enum: ["ALLOW_ONCE", "DENY_ONCE"],
        },
      },
    },
  },
};

type Sent = {
  headers: Record<string, string>;
  body: {
    id: string;
    method: string;
    params: Record<string, unknown> & { _meta: Record<string, unknown> };
  };
};

/** A fake 2026-07-28 server answering each request with the next reply. */
function fakeServer(replies: Array<(id: string) => unknown>) {
  const sent: Sent[] = [];
  const fetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Sent["body"];
    sent.push({
      headers: init?.headers as Record<string, string>,
      body,
    });
    const reply = replies.shift();
    if (!reply) throw new Error("unexpected request");
    return new Response(JSON.stringify(reply(body.id)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  return {
    sent,
    target: {
      url: new URL("https://sheets.example/mcp/v1"),
      headers: { authorization: "Bearer token" },
      credentialHeaders: { authorization: "Bearer token" },
      fetch,
      signsRequests: false,
    },
  };
}

describe("isMissingElicitationCapability", () => {
  test("recognizes the refusal in an HTTP 400 the SDK raised", () => {
    const error = new StreamableHTTPError(
      400,
      `Error POSTing to endpoint: ${JSON.stringify(refusal)}`,
    );
    expect(isMissingElicitationCapability(error)).toBe(true);
  });

  test("recognizes the refusal as a JSON-RPC error", () => {
    const error = new McpError(
      -32021,
      refusal.error.message,
      refusal.error.data,
    );
    expect(isMissingElicitationCapability(error)).toBe(true);
  });

  test("ignores other errors and refusals for other capabilities", () => {
    expect(
      isMissingElicitationCapability(
        new McpError(-32021, "needs sampling", {
          requiredCapabilities: { sampling: {} },
        }),
      ),
    ).toBe(false);
    expect(
      isMissingElicitationCapability(
        new McpError(-32021, "needs both", {
          requiredCapabilities: { elicitation: {}, sampling: {} },
        }),
      ),
    ).toBe(false);
    expect(
      isMissingElicitationCapability(
        new StreamableHTTPError(400, "Error POSTing to endpoint: Bad Request"),
      ),
    ).toBe(false);
    expect(
      isMissingElicitationCapability(new McpError(-32602, "bad params")),
    ).toBe(false);
    expect(isMissingElicitationCapability(new Error("boom"))).toBe(false);
  });
});

describe("callToolWithStatelessElicitation", () => {
  test("declares elicitation per request, asks the handler, and sends the answer back", async () => {
    const server = fakeServer([
      (id) => ({
        jsonrpc: "2.0",
        id,
        result: {
          resultType: "input_required",
          inputRequests: { approval_choice: approvalRequest },
          requestState: "opaque-state",
        },
      }),
      (id) => ({
        jsonrpc: "2.0",
        id,
        result: {
          resultType: "complete",
          content: [{ type: "text", text: "Added sheet" }],
          isError: false,
        },
      }),
    ]);
    const handler = vi.fn<McpElicitationHandler>(async () => ({
      action: "accept" as const,
      content: { approval_choice: "ALLOW_ONCE" },
    }));

    const result = await callToolWithStatelessElicitation({
      target: server.target,
      toolName: "add_sheet",
      args: { spreadsheetId: "abc" },
      handler,
      signal: new AbortController().signal,
    });

    expect(result).toEqual({
      content: [{ type: "text", text: "Added sheet" }],
      isError: false,
    });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[0]).toMatchObject({
      method: "elicitation/create",
      params: { mode: "form", message: "Add a sheet to **Budget**?" },
    });

    const [first, second] = server.sent;
    for (const request of [first, second]) {
      expect(request?.headers).toMatchObject({
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "add_sheet",
        authorization: "Bearer token",
      });
      expect(request?.body.params._meta).toMatchObject({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {
          elicitation: { form: {} },
        },
      });
      expect(request?.body.params).toMatchObject({
        name: "add_sheet",
        arguments: { spreadsheetId: "abc" },
      });
    }
    expect(first?.body.params).not.toHaveProperty("inputResponses");
    expect(second?.body.params).toMatchObject({
      requestState: "opaque-state",
      inputResponses: {
        approval_choice: {
          action: "accept",
          content: { approval_choice: "ALLOW_ONCE" },
        },
      },
    });
    expect(second?.body.id).not.toBe(first?.body.id);
  });

  test("returns a result without resultType as it is", async () => {
    const server = fakeServer([
      (id) => ({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "ok" }] },
      }),
    ]);
    const handler = vi.fn();

    const result = await callToolWithStatelessElicitation({
      target: server.target,
      toolName: "read",
      args: undefined,
      handler,
      signal: new AbortController().signal,
    });

    expect(result).toEqual({ content: [{ type: "text", text: "ok" }] });
    expect(handler).not.toHaveBeenCalled();
    expect(server.sent[0]?.body.params).not.toHaveProperty("arguments");
  });

  test("throws the server's error answer as an McpError", async () => {
    const server = fakeServer([
      (id) => ({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Unknown tool" },
      }),
    ]);

    await expect(
      callToolWithStatelessElicitation({
        target: server.target,
        toolName: "nope",
        args: {},
        handler: vi.fn(),
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  test("refuses a question it cannot answer", async () => {
    const server = fakeServer([
      (id) => ({
        jsonrpc: "2.0",
        id,
        result: {
          resultType: "input_required",
          inputRequests: {
            llm: { method: "sampling/createMessage", params: {} },
          },
        },
      }),
    ]);
    const handler = vi.fn();

    await expect(
      callToolWithStatelessElicitation({
        target: server.target,
        toolName: "summarize",
        args: {},
        handler,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/sampling\/createMessage/);
    expect(handler).not.toHaveBeenCalled();
  });

  test("gives up on a server that never stops asking", async () => {
    const asking = (id: string) => ({
      jsonrpc: "2.0",
      id,
      result: {
        resultType: "input_required",
        inputRequests: { approval_choice: approvalRequest },
        requestState: "again",
      },
    });
    const server = fakeServer(Array.from({ length: 9 }, () => asking));

    await expect(
      callToolWithStatelessElicitation({
        target: server.target,
        toolName: "add_sheet",
        args: {},
        handler: async () => ({ action: "cancel" }),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/kept asking/);
    expect(server.sent).toHaveLength(9);
  });
});
