import {
  ARCHESTRA_TOOL_PREFIX,
  isAgentTool,
  TOOL_LOAD_SKILL_FULL_NAME,
  TOOL_RUN_TOOL_FULL_NAME,
  TOOL_START_AGENT_RUN_FULL_NAME,
} from "@archestra/shared";
import type { UIMessageChunk } from "ai";
import { A2A_ACTIVITY_EXTENSION_URI } from "@/agents/a2a/a2a-extensions";
import {
  type A2AProtocolStreamResponse,
  A2AProtocolTaskState,
} from "@/agents/a2a/a2a-protocol";

/**
 * Progress of a task's run, for a client that renders what the agent is doing
 * without reading what it says or sees: a tool started or settled, a run was
 * delegated or came back. An activity names the tool and its category. It
 * never carries arguments, output, prompts or error text.
 */
export type A2AActivity =
  | {
      kind: "tool.started" | "tool.completed" | "tool.failed";
      toolCallId: string;
      toolName: string;
      category: A2AActivityCategory;
    }
  | {
      kind: "delegation.started" | "delegation.completed";
      /** The delegated run's task: fetch or subscribe to it by this ID. */
      childTaskId: string;
      childAgentId: string;
      childAgentName: string;
    };

type A2AActivityCategory = "platform" | "skill" | "delegation" | "mcp";

/**
 * An activity as a stream event. A2A v1.0 has no progress event, so it is a
 * Working status update whose `metadata` carries the activity under the
 * extension's URI. `status.timestamp` is the protocol's own field for when a
 * status was recorded.
 */
export function buildA2AActivityEvent(params: {
  taskId: string;
  contextId: string;
  activity: A2AActivity;
}): A2AProtocolStreamResponse {
  return {
    statusUpdate: {
      taskId: params.taskId,
      contextId: params.contextId,
      status: {
        state: A2AProtocolTaskState.Working,
        timestamp: new Date().toISOString(),
      },
      metadata: { [A2A_ACTIVITY_EXTENSION_URI]: params.activity },
    },
  };
}

/** Whether a persisted stream event is an activity, not a state change. */
export function isA2AActivityEvent(event: A2AProtocolStreamResponse): boolean {
  const metadata: unknown = event.statusUpdate?.metadata;
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    A2A_ACTIVITY_EXTENSION_URI in metadata
  );
}

/**
 * Turn the run's message chunks into tool activities. A settle chunk carries
 * only the call's ID, so the tracker remembers each started call's name.
 */
export function createA2AToolActivityTracker(
  emit: (activity: A2AActivity) => void,
): (chunk: UIMessageChunk) => void {
  const started = new Map<string, string>();
  const settle = (
    toolCallId: string,
    kind: "tool.completed" | "tool.failed",
  ) => {
    const toolName = started.get(toolCallId);
    if (toolName === undefined) return;
    started.delete(toolCallId);
    emit({ kind, toolCallId, toolName, category: categoryOf(toolName) });
  };
  return (chunk) => {
    switch (chunk.type) {
      case "tool-input-available": {
        const toolName = dispatchedToolName(chunk.toolName, chunk.input);
        started.set(chunk.toolCallId, toolName);
        emit({
          kind: "tool.started",
          toolCallId: chunk.toolCallId,
          toolName,
          category: categoryOf(toolName),
        });
        return;
      }
      case "tool-input-error": {
        // The model's arguments were rejected: the call never ran.
        emit({
          kind: "tool.failed",
          toolCallId: chunk.toolCallId,
          toolName: chunk.toolName,
          category: categoryOf(chunk.toolName),
        });
        return;
      }
      case "tool-output-available":
        return settle(chunk.toolCallId, "tool.completed");
      case "tool-output-error":
        return settle(chunk.toolCallId, "tool.failed");
    }
  };
}

/**
 * The activity for a tool call seen from outside the run's own message
 * stream: a call an Agent Runtime run made through the MCP gateway.
 */
export function buildA2AToolActivity(params: {
  kind: "tool.started" | "tool.completed" | "tool.failed";
  toolCallId: string;
  toolName: string;
  input: unknown;
}): A2AActivity {
  const toolName = dispatchedToolName(params.toolName, params.input);
  return {
    kind: params.kind,
    toolCallId: params.toolCallId,
    toolName,
    category: categoryOf(toolName),
  };
}

// === Internal helpers ===

/**
 * The tool a call reaches. An agent that finds its tools by search calls every
 * one of them through the dispatcher, so the dispatcher's name says nothing:
 * the tool it was asked to run does. Only the name is read from the input.
 */
function dispatchedToolName(toolName: string, input: unknown): string {
  if (toolName !== TOOL_RUN_TOOL_FULL_NAME) return toolName;
  const target =
    typeof input === "object" && input !== null
      ? (input as { tool_name?: unknown }).tool_name
      : undefined;
  return typeof target === "string" && target !== "" ? target : toolName;
}

/** A coarse, payload-free class for a tool, read from its name alone. */
function categoryOf(toolName: string): A2AActivityCategory {
  if (isAgentTool(toolName) || toolName === TOOL_START_AGENT_RUN_FULL_NAME) {
    return "delegation";
  }
  if (toolName === TOOL_LOAD_SKILL_FULL_NAME) return "skill";
  if (toolName.startsWith(ARCHESTRA_TOOL_PREFIX)) return "platform";
  return "mcp";
}
