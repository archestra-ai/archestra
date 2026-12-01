import type { ArchestraToolShortName } from "@archestra/shared";
import { describe, expect, it } from "vitest";
import {
  collectRemedyTargetsFromCalls,
  getBlockedCircleAccessibleLabel,
  getRemedyCircleAccessibleLabel,
  type RemedyToolCall,
} from "./openappa-remedy-target";

describe("remedy targets", () => {
  it("links remedies past unrelated parallel calls and out-of-order execution", () => {
    const result = collectRemedyTargetsFromCalls(
      [
        blockedCall(
          "blocked-1",
          "fs__read_file",
          { path: "/a.txt" },
          "offer-1",
        ),
        allowedCall("allowed-1", "fs__list_dir"),
        blockedCall(
          "blocked-2",
          "fs__read_file",
          { path: "/b.txt" },
          "offer-2",
        ),
        remedyCall("remedy-2", "offer-2"),
        remedyCall("remedy-1", "offer-1"),
      ],
      getToolShortName,
    );

    expect(result.byRemedyToolCallId.get("remedy-2")?.blockedToolCallId).toBe(
      "blocked-2",
    );
    expect(result.byRemedyToolCallId.get("remedy-1")?.blockedToolCallId).toBe(
      "blocked-1",
    );
    expect(
      result.blockedAttempts.map((target) => target.attemptNumber),
    ).toEqual([1, 2]);
    expect(result.blockedAttempts[0].totalBlockedAttempts).toBe(2);
  });

  it("distinguishes repeated blocked calls to the same tool by their arguments", () => {
    const result = collectRemedyTargetsFromCalls(
      [
        blockedCall(
          "blocked-a",
          "fs__read_file",
          { path: "/secret-a.md" },
          "offer-a",
        ),
        blockedCall(
          "blocked-b",
          "fs__read_file",
          { path: "/secret-b.md" },
          "offer-b",
        ),
        remedyCall("remedy-b", "offer-b"),
        remedyCall("remedy-a", "offer-a"),
      ],
      getToolShortName,
    );
    const [first, second] = result.blockedAttempts;

    expect(first).toMatchObject({
      argSummary: "/secret-a.md",
      attemptNumber: 1,
      sameToolAttemptNumber: 1,
      sameToolBlockedCount: 2,
    });
    expect(second).toMatchObject({
      argSummary: "/secret-b.md",
      attemptNumber: 2,
      sameToolAttemptNumber: 2,
      sameToolBlockedCount: 2,
    });
    expect(getRemedyCircleAccessibleLabel(first, result.blockedAttempts)).toBe(
      "execute remedy plan for read file (/secret-a.md)",
    );
    expect(getRemedyCircleAccessibleLabel(second, result.blockedAttempts)).toBe(
      "execute remedy plan for read file (/secret-b.md)",
    );
    expect(getBlockedCircleAccessibleLabel(first, result.blockedAttempts)).toBe(
      "read file (/secret-a.md)",
    );
    expect(
      getBlockedCircleAccessibleLabel(second, result.blockedAttempts),
    ).toBe("read file (/secret-b.md)");
  });

  it("adds the attempt number when repeated calls have identical arguments", () => {
    const result = collectRemedyTargetsFromCalls(
      [
        blockedCall("blocked-1", "fs__read_file", { path: "/same" }, "offer-1"),
        blockedCall("blocked-2", "fs__read_file", { path: "/same" }, "offer-2"),
      ],
      getToolShortName,
    );

    expect(
      getRemedyCircleAccessibleLabel(
        result.blockedAttempts[1],
        result.blockedAttempts,
      ),
    ).toBe("execute remedy plan for read file #2 (/same)");
  });

  it("links every remedy invocation in a multi-step human approval flow", () => {
    const result = collectRemedyTargetsFromCalls(
      [
        blockedCall(
          "blocked-1",
          "fs__read_file",
          { path: "/a.txt" },
          "offer-1",
        ),
        remedyCall("remedy-before-approval", "offer-1", {
          output: "review_required",
        }),
        allowedCall("ask-user-1", "archestra__ask_user"),
        remedyCall("remedy-after-approval", "offer-1"),
      ],
      getToolShortName,
    );
    const target = result.byBlockedToolCallId.get("blocked-1");

    expect(target?.remedyToolCallIds).toEqual([
      "remedy-before-approval",
      "remedy-after-approval",
    ]);
    expect(result.byRemedyToolCallId.get("remedy-before-approval")).toBe(
      target,
    );
    expect(result.byRemedyToolCallId.get("remedy-after-approval")).toBe(target);
  });

  it("unwraps execute_remedy_plan dispatched through run_tool", () => {
    const result = collectRemedyTargetsFromCalls(
      [
        blockedCall(
          "blocked-1",
          "fs__read_file",
          { path: "/a.txt" },
          "offer-1",
        ),
        {
          toolName: "archestra__run_tool",
          part: toolPart("run-1", "archestra__run_tool", {
            tool_name: "execute_remedy_plan",
            tool_args: JSON.stringify({
              offer_id: "offer-1",
              plan: "Continue",
            }),
          }),
        },
      ],
      getToolShortName,
    );

    expect(result.byRemedyToolCallId.get("run-1")?.blockedToolCallId).toBe(
      "blocked-1",
    );
  });

  it("does not link a return-floor declaration without an offer id", () => {
    const result = collectRemedyTargetsFromCalls(
      [
        {
          toolName: "archestra__execute_remedy_plan",
          part: toolPart("floor-1", "archestra__execute_remedy_plan", {
            label: { trust: "suspicious", audience: ["self"] },
          }),
        },
      ],
      getToolShortName,
    );

    expect(result.byRemedyToolCallId.get("floor-1")).toBeUndefined();
    expect(result.blockedAttempts).toEqual([]);
  });

  it("keeps the first blocked call when later output quotes its offer id", () => {
    const result = collectRemedyTargetsFromCalls(
      [
        blockedCall("original", "fs__read_file", { path: "/first" }, "offer-1"),
        {
          toolName: "fs__write_file",
          part: toolPart(
            "later",
            "fs__write_file",
            { path: "/second" },
            '[appa] Blocked. Earlier remedy was offer_id: "offer-1"',
          ),
        },
        remedyCall("remedy-1", "offer-1"),
      ],
      getToolShortName,
    );

    expect(result.byRemedyToolCallId.get("remedy-1")?.blockedToolCallId).toBe(
      "original",
    );
    expect(result.blockedAttempts).toHaveLength(2);
  });

  it("collects structured post-call refusals without replacing earlier notices", () => {
    const result = collectRemedyTargetsFromCalls(
      [
        {
          toolName: "archestra__read_peer_message",
          part: toolPart(
            "peer-1",
            "archestra__read_peer_message",
            { message_id: "message-1" },
            { offers: [{ offer_id: "offer-peer" }] },
          ),
        },
        remedyCall("remedy-peer", "offer-peer"),
      ],
      getToolShortName,
    );

    expect(result.byRemedyToolCallId.get("remedy-peer")).toMatchObject({
      blockedToolCallId: "peer-1",
      toolName: "archestra__read_peer_message",
      argSummary: "message-1",
    });
  });

  it("reads an unquoted offer id from a refusal error without tool output", () => {
    const result = collectRemedyTargetsFromCalls(
      [
        {
          toolName: "archestra__read_peer_message",
          part: {
            ...toolPart("peer-error", "archestra__read_peer_message", {
              message_id: "message-1",
            }),
            state: "output-error",
            output: undefined,
          } as never,
          errorText: "[appa] Blocked. Remedy offer_id: test_1",
        },
        remedyCall("remedy-error", "test_1"),
      ],
      getToolShortName,
    );

    expect(
      result.byRemedyToolCallId.get("remedy-error")?.blockedToolCallId,
    ).toBe("peer-error");
  });

  it("associates multiple offers with one blocked attempt", () => {
    const result = collectRemedyTargetsFromCalls(
      [
        blockedCall("blocked-1", "fs__read_file", { path: "/a" }, [
          "offer-1",
          "offer-2",
        ]),
        remedyCall("remedy-2", "offer-2"),
      ],
      getToolShortName,
    );

    expect(result.blockedAttempts).toHaveLength(1);
    expect(result.byRemedyToolCallId.get("remedy-2")?.blockedToolCallId).toBe(
      "blocked-1",
    );
  });
});

function blockedCall(
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
  offerIds: string | string[],
): RemedyToolCall {
  const offers = Array.isArray(offerIds) ? offerIds : [offerIds];
  const ruling = offers
    .map(
      (offerId, index) =>
        `offer_id: ${index % 2 === 0 ? `"${offerId}"` : offerId}`,
    )
    .join("\n");
  return {
    toolName: "archestra__get_remedy_plans",
    part: {
      ...toolPart("unused", "archestra__get_remedy_plans", {
        tool: toolName,
        arguments: input,
        ruling,
        notice: { call_id: toolCallId },
      }),
      toolCallId,
      output: ruling,
    } as never,
  };
}

function remedyCall(
  toolCallId: string,
  offerId: string,
  options: { output?: unknown } = {},
): RemedyToolCall {
  return {
    toolName: "archestra__execute_remedy_plan",
    part: {
      ...toolPart(toolCallId, "archestra__execute_remedy_plan", {
        offer_id: offerId,
        plan: "Continue",
      }),
      output: options.output ?? "done",
    } as never,
  };
}

function allowedCall(toolCallId: string, toolName: string): RemedyToolCall {
  return {
    toolName,
    part: toolPart(toolCallId, toolName, {}, "ok"),
  };
}

function toolPart(
  toolCallId: string,
  toolName: string,
  input: unknown,
  output: unknown = "done",
): RemedyToolCall["part"] {
  return {
    type: `tool-${toolName}`,
    toolCallId,
    state: "output-available",
    input,
    output,
  } as never;
}

function getToolShortName(name: string): ArchestraToolShortName | null {
  return name.startsWith("archestra__")
    ? (name.slice("archestra__".length) as ArchestraToolShortName)
    : null;
}
