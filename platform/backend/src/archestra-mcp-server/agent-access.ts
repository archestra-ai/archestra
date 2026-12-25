import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { requireAgentAccess } from "@/services/agent-access";
import { ApiError } from "@/types";
import { errorResult } from "./helpers";
import type { ArchestraContext } from "./types";

/**
 * Refuses a tool call that names an agent the caller may not act on, with the
 * reason the REST API gives. Null means the call may go on.
 *
 * A tool that takes an agent id as an argument calls this before it reads or
 * writes anything keyed by that id: the id is the caller's claim, and a model
 * method that takes one does not check whose agent it is.
 */
export async function agentAccessDenied(params: {
  agentId: string;
  context: ArchestraContext;
  action: "read" | "update";
  /** For settings an LLM proxy does not have, which its route refuses. */
  refuseLlmProxy?: boolean;
}): Promise<CallToolResult | null> {
  const { context, agentId, action } = params;
  if (!context.userId || !context.organizationId)
    return errorResult("User context not available.");
  try {
    const agent = await requireAgentAccess({
      agentId,
      organizationId: context.organizationId,
      userId: context.userId,
      action,
    });
    if (params.refuseLlmProxy && agent.agentType === "llm_proxy")
      return errorResult("An LLM proxy has no knowledge sources.");
    return null;
  } catch (error) {
    if (error instanceof ApiError) return errorResult(error.message);
    throw error;
  }
}
