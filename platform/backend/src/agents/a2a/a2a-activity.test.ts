import {
  TOOL_LOAD_SKILL_FULL_NAME,
  TOOL_RUN_TOOL_FULL_NAME,
  TOOL_START_AGENT_RUN_FULL_NAME,
} from "@archestra/shared";
import { describe, expect, test } from "vitest";
import {
  type A2AActivity,
  buildA2AActivityEvent,
  createA2AToolActivityTracker,
  isA2AActivityEvent,
} from "./a2a-activity";
import { A2A_ACTIVITY_EXTENSION_URI } from "./a2a-extensions";

function track() {
  const activities: A2AActivity[] = [];
  return {
    activities,
    onChunk: createA2AToolActivityTracker((activity) =>
      activities.push(activity),
    ),
  };
}

describe("createA2AToolActivityTracker", () => {
  test("reports a tool call from start to result, by name and category only", () => {
    const { activities, onChunk } = track();
    onChunk({
      type: "tool-input-available",
      toolCallId: "call-1",
      toolName: "github__create_issue",
      input: { title: "a secret title" },
    });
    onChunk({
      type: "tool-output-available",
      toolCallId: "call-1",
      output: { url: "https://example.com/secret" },
    });

    expect(activities).toEqual([
      {
        kind: "tool.started",
        toolCallId: "call-1",
        toolName: "github__create_issue",
        category: "mcp",
      },
      {
        kind: "tool.completed",
        toolCallId: "call-1",
        toolName: "github__create_issue",
        category: "mcp",
      },
    ]);
    expect(JSON.stringify(activities)).not.toContain("secret");
  });

  test("names the tool a dispatcher call reaches, not the dispatcher", () => {
    const { activities, onChunk } = track();
    onChunk({
      type: "tool-input-available",
      toolCallId: "call-1",
      toolName: TOOL_RUN_TOOL_FULL_NAME,
      input: { tool_name: TOOL_START_AGENT_RUN_FULL_NAME, tool_args: {} },
    });
    onChunk({
      type: "tool-input-available",
      toolCallId: "call-2",
      toolName: TOOL_RUN_TOOL_FULL_NAME,
      input: {},
    });

    expect(activities).toMatchObject([
      { toolName: TOOL_START_AGENT_RUN_FULL_NAME, category: "delegation" },
      { toolName: TOOL_RUN_TOOL_FULL_NAME, category: "platform" },
    ]);
  });

  test("a thrown tool and rejected arguments are failures", () => {
    const { activities, onChunk } = track();
    onChunk({
      type: "tool-input-available",
      toolCallId: "call-1",
      toolName: TOOL_LOAD_SKILL_FULL_NAME,
      input: { name: "refund-policy" },
    });
    onChunk({
      type: "tool-output-error",
      toolCallId: "call-1",
      errorText: "the server is down",
    });
    onChunk({
      type: "tool-input-error",
      toolCallId: "call-2",
      toolName: "github__create_issue",
      input: "not json",
      errorText: "invalid arguments",
    });

    expect(activities).toEqual([
      {
        kind: "tool.started",
        toolCallId: "call-1",
        toolName: TOOL_LOAD_SKILL_FULL_NAME,
        category: "skill",
      },
      {
        kind: "tool.failed",
        toolCallId: "call-1",
        toolName: TOOL_LOAD_SKILL_FULL_NAME,
        category: "skill",
      },
      {
        kind: "tool.failed",
        toolCallId: "call-2",
        toolName: "github__create_issue",
        category: "mcp",
      },
    ]);
    expect(JSON.stringify(activities)).not.toContain("the server is down");
  });

  test("a result for a call it never saw start is not reported", () => {
    const { activities, onChunk } = track();
    onChunk({
      type: "tool-output-available",
      toolCallId: "unknown",
      output: {},
    });
    onChunk({ type: "text-delta", id: "text-1", delta: "hello" });
    expect(activities).toEqual([]);
  });
});

describe("buildA2AActivityEvent", () => {
  test("is a working status update that carries the activity under the extension's URI", () => {
    const activity: A2AActivity = {
      kind: "delegation.started",
      childTaskId: "child-task",
      childAgentId: "agent-2",
      childAgentName: "Researcher",
    };
    const event = buildA2AActivityEvent({
      taskId: "task-1",
      contextId: "context-1",
      activity,
    });

    expect(event.statusUpdate).toMatchObject({
      taskId: "task-1",
      contextId: "context-1",
      status: { state: "TASK_STATE_WORKING" },
      metadata: { [A2A_ACTIVITY_EXTENSION_URI]: activity },
    });
    expect(isA2AActivityEvent(event)).toBe(true);
    expect(
      isA2AActivityEvent({
        statusUpdate: {
          taskId: "task-1",
          contextId: "context-1",
          status: { state: "TASK_STATE_WORKING" },
        },
      }),
    ).toBe(false);
  });
});
