import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ApiError } from "@/types";
import { catchError, errorResult } from "./helpers";
import type { ArchestraContext } from "./types";

/**
 * The person or service account a tool call acts for, as the services take
 * it. Null for a credential that carries no user (an organization or team
 * token): a service that resolves permissions for one principal cannot serve
 * it.
 */
export function toolCaller(
  context: ArchestraContext,
): { userId: string; organizationId: string } | null {
  if (!context.userId || !context.organizationId) return null;
  return { userId: context.userId, organizationId: context.organizationId };
}

export const NO_CALLER_MESSAGE =
  "This tool acts as a user or service account. This credential carries neither.";

/**
 * Runs a tool body that calls a service shared with a REST route. A refusal
 * the service throws as an `ApiError` reaches the model with the message the
 * route would answer; anything else is a fault.
 */
export async function callService(
  action: string,
  run: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ApiError) return errorResult(error.message);
    return catchError(error, action);
  }
}
