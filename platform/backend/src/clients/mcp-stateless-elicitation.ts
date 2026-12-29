import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import {
  type CallToolResult,
  type ClientNotification,
  type ClientRequest,
  type ElicitRequest,
  ElicitRequestSchema,
  type ElicitResult,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import {
  type McpElicitationHandler,
  withMcpElicitationCapability,
} from "@/clients/mcp-elicitation";
import { isObject } from "@/clients/mcp-files/is-object";
import {
  sendStatelessRequest,
  type UpstreamHttpTarget,
} from "@/clients/mcp-files/stateless-upstream";
import logger from "@/logging";
import { MISSING_REQUIRED_CLIENT_CAPABILITY_ERROR_CODE } from "@/routes/mcp-gateway/protocol";

/**
 * Tool calls that need elicitation on an upstream server that speaks
 * 2026-07-28.
 *
 * The pooled upstream connections speak 2025-11-25 and declare elicitation
 * once, in `initialize`. A server built for 2026-07-28 (Google's Workspace MCP
 * servers, for one) keeps no session: it reads the client's capabilities from
 * each request's `_meta`, finds none on the pooled `tools/call`, and refuses a
 * call that needs a person's confirmation with MissingRequiredClientCapability
 * (-32021). Such a server does not send `elicitation/create` either: it
 * answers with an `input_required` result, and the client sends the call again
 * with the answers (MRTR).
 *
 * So a call refused that way, by a caller that can ask its person, is sent
 * again here as 2026-07-28 requests declaring elicitation, and each question
 * the server returns goes to the caller's elicitation handler.
 */

/** The `resultType` of a result that asks the client for input first. */
const INPUT_REQUIRED_RESULT_TYPE = "input_required";

/** Most rounds of questions one call goes through before giving up. */
const MAX_INPUT_ROUNDS = 8;

/**
 * Whether a failed pooled `tools/call` was the server refusing it for want of
 * the elicitation capability, and nothing else. The server refuses before it
 * runs the tool, so sending the call again cannot run it twice.
 *
 * A 2026-07-28 server answers the refusal with HTTP 400, which the SDK turns
 * into a {@link StreamableHTTPError} carrying the body; one that answers
 * HTTP 200 gives a JSON-RPC error, which the SDK turns into an
 * {@link McpError}.
 */
export function isMissingElicitationCapability(error: unknown): boolean {
  if (error instanceof McpError) {
    return (
      error.code === MISSING_REQUIRED_CLIENT_CAPABILITY_ERROR_CODE &&
      requiresOnlyElicitation(error.data)
    );
  }
  if (!(error instanceof StreamableHTTPError)) return false;
  const body = jsonRpcErrorInMessage(error.message);
  return (
    body?.code === MISSING_REQUIRED_CLIENT_CAPABILITY_ERROR_CODE &&
    requiresOnlyElicitation(body.data)
  );
}

/**
 * Make one tool call as 2026-07-28 requests declaring elicitation, answering
 * each `input_required` round with `handler`.
 *
 * Throws {@link McpError} when the server answers with an error, and
 * `StatelessUpstreamError` when it does not answer at all.
 */
export async function callToolWithStatelessElicitation(params: {
  target: UpstreamHttpTarget;
  toolName: string;
  args: Record<string, unknown> | undefined;
  handler: McpElicitationHandler;
  signal: AbortSignal;
}): Promise<CallToolResult> {
  const { target, toolName, args, handler, signal } = params;
  const clientCapabilities = withMcpElicitationCapability({});
  let requestState: unknown;
  let inputResponses: Record<string, ElicitResult> | undefined;

  for (let round = 0; round <= MAX_INPUT_ROUNDS; round++) {
    const outcome = await sendStatelessRequest({
      target,
      method: "tools/call",
      name: toolName,
      requestParams: {
        name: toolName,
        ...(args !== undefined && { arguments: args }),
        ...(requestState !== undefined && { requestState }),
        ...(inputResponses !== undefined && { inputResponses }),
      },
      clientCapabilities,
      signal,
    });
    if (outcome.kind === "error") {
      throw new McpError(
        outcome.error.code,
        outcome.error.message,
        outcome.error.data,
      );
    }

    const { result } = outcome;
    if (result.resultType !== INPUT_REQUIRED_RESULT_TYPE) {
      return toCallToolResult(result);
    }

    const requests = result.inputRequests;
    if (!isObject(requests) || Object.keys(requests).length === 0) {
      throw new McpError(
        -32603,
        "The MCP server asked for input without saying what it needs.",
      );
    }
    inputResponses = {};
    for (const [key, request] of Object.entries(requests)) {
      inputResponses[key] = await answer(handler, request, signal);
    }
    requestState = result.requestState;
    logger.debug(
      { toolName, round, keys: Object.keys(inputResponses) },
      "Answered an MCP server's input request; sending the tool call again",
    );
  }
  throw new McpError(
    -32603,
    `The MCP server kept asking for input after ${MAX_INPUT_ROUNDS} answers.`,
  );
}

// === Internal helpers ===

/** Whether the capabilities a refusal names are elicitation only. */
function requiresOnlyElicitation(data: unknown): boolean {
  if (!isObject(data)) return false;
  const required = data.requiredCapabilities;
  if (!isObject(required)) return false;
  const names = Object.keys(required);
  return names.length === 1 && names[0] === "elicitation";
}

/**
 * The JSON-RPC error in the text of an SDK HTTP error, which ends with the
 * response body.
 */
function jsonRpcErrorInMessage(
  message: string,
): { code: unknown; data: unknown } | undefined {
  const start = message.indexOf("{");
  if (start === -1) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(message.slice(start));
  } catch {
    return undefined;
  }
  if (!isObject(body) || !isObject(body.error)) return undefined;
  return { code: body.error.code, data: body.error.data };
}

/** Ask the caller one of the server's questions. */
async function answer(
  handler: McpElicitationHandler,
  request: unknown,
  signal: AbortSignal,
): Promise<ElicitResult> {
  const parsed = ElicitRequestSchema.safeParse(request);
  if (!parsed.success) {
    const method = isObject(request) ? request.method : undefined;
    throw new McpError(
      -32603,
      `The MCP server asked for input this client cannot give${
        typeof method === "string" ? ` (${method})` : ""
      }.`,
    );
  }
  return await handler(parsed.data as ElicitRequest, requestExtra(signal));
}

/**
 * What a handler gets beside the question. The handlers read only `signal`;
 * the rest belongs to a server request on a live connection, which a
 * stateless round has none of.
 */
function requestExtra(
  signal: AbortSignal,
): RequestHandlerExtra<ClientRequest, ClientNotification> {
  return {
    signal,
    requestId: "",
    sendNotification: async () => {},
    sendRequest: async () => {
      throw new Error("A stateless MCP round cannot send requests");
    },
  } as RequestHandlerExtra<ClientRequest, ClientNotification>;
}

function toCallToolResult(result: Record<string, unknown>): CallToolResult {
  const { resultType: _resultType, ...rest } = result;
  return {
    ...rest,
    content: Array.isArray(rest.content) ? rest.content : [],
  } as CallToolResult;
}
