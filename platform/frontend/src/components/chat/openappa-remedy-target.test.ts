import type { ArchestraToolShortName } from "@archestra/shared";
import { describe, expect, it } from "vitest";
import {
  collectRemedyTargetsFromCalls,
  getBlockedCircleAccessibleLabel,
  getReleasedCircleAccessibleLabel,
  getRemedyCircleAccessibleLabel,
  linearizeByGuardedChain,
  type RemedyToolCall,
} from "./openappa-remedy-target";

describe("remedy targets", () => {
  it("correlates blocked calls, out-of-order remedies, and out-of-order released retries into causal chains", () => {
    const calls: RemedyToolCall[] = [
      blockedCall("blocked-1", "fs__read_file", { path: "/a.txt" }, "offer-1"),
      allowedCall("allowed-1", "fs__list_dir"),
      blockedCall("blocked-2", "fs__read_file", { path: "/b.txt" }, "offer-2"),
      remedyCall("remedy-2", "offer-2"),
      remedyCall("remedy-1", "offer-1"),
      allowedCall("retry-2", "fs__read_file", { path: "/b.txt" }),
      allowedCall("retry-1", "fs__read_file", { path: "/a.txt" }),
    ];
    const result = collectRemedyTargetsFromCalls(calls, getToolShortName);

    expect(result.byRemedyToolCallId.get("remedy-2")?.blockedToolCallId).toBe(
      "blocked-2",
    );
    expect(result.byRemedyToolCallId.get("remedy-1")?.blockedToolCallId).toBe(
      "blocked-1",
    );
    expect(
      result.byBlockedToolCallId.get("blocked-1")?.memberToolCallIds,
    ).toEqual(["blocked-1", "remedy-1", "retry-1"]);
    expect(
      result.byBlockedToolCallId.get("blocked-2")?.memberToolCallIds,
    ).toEqual(["blocked-2", "remedy-2", "retry-2"]);

    const segments = linearizeByGuardedChain(
      calls,
      (call) => call.part.toolCallId,
      result,
    );
    expect(
      segments.map((segment) =>
        segment.kind === "chain"
          ? {
              kind: "chain",
              ids: segment.items.map((entry) => entry.part.toolCallId),
            }
          : { kind: "standalone", id: segment.item.part.toolCallId },
      ),
    ).toEqual([
      { kind: "chain", ids: ["blocked-1", "remedy-1", "retry-1"] },
      { kind: "standalone", id: "allowed-1" },
      { kind: "chain", ids: ["blocked-2", "remedy-2", "retry-2"] },
    ]);
  });

  it("distinguishes repeated blocked calls to the same tool by their arguments without numeric ordinals", () => {
    const result = collectRemedyTargetsFromCalls(
      [
        blockedCall(
          "blocked-a",
          "fs__read_file",
          { path: "/etc/archestra/incidents/inc-482-timeline.md" },
          "offer-a",
        ),
        blockedCall(
          "blocked-b",
          "fs__read_file",
          { path: "/etc/archestra/runbooks/eu-west-failover.md" },
          "offer-b",
        ),
        remedyCall("remedy-b", "offer-b"),
        remedyCall("remedy-a", "offer-a"),
        allowedCall("retry-b", "fs__read_file", {
          path: "/etc/archestra/runbooks/eu-west-failover.md",
        }),
        allowedCall("retry-a", "fs__read_file", {
          path: "/etc/archestra/incidents/inc-482-timeline.md",
        }),
      ],
      getToolShortName,
    );
    const [first, second] = result.blockedAttempts;

    expect(first).toMatchObject({
      argSummary: "/etc/archestra/incidents/inc-482-timeline.md",
      conciseArgSummary: "inc-482-timeline.md",
      sameToolBlockedCount: 2,
      releasedToolCallId: "retry-a",
    });
    expect(second).toMatchObject({
      argSummary: "/etc/archestra/runbooks/eu-west-failover.md",
      conciseArgSummary: "eu-west-failover.md",
      sameToolBlockedCount: 2,
      releasedToolCallId: "retry-b",
    });
    expect(getRemedyCircleAccessibleLabel(first)).toBe(
      "execute remedy plan for read file (inc-482-timeline.md)",
    );
    expect(getRemedyCircleAccessibleLabel(second)).toBe(
      "execute remedy plan for read file (eu-west-failover.md)",
    );
    expect(getBlockedCircleAccessibleLabel(first)).toBe(
      "read file (inc-482-timeline.md)",
    );
    expect(getBlockedCircleAccessibleLabel(second)).toBe(
      "read file (eu-west-failover.md)",
    );
    expect(getReleasedCircleAccessibleLabel(first)).toBe(
      "read file (inc-482-timeline.md)",
    );
    expect(getReleasedCircleAccessibleLabel(second)).toBe(
      "read file (eu-west-failover.md)",
    );
  });

  it("uses plain words rather than numeric ordinals when repeated calls have identical arguments", () => {
    const result = collectRemedyTargetsFromCalls(
      [
        blockedCall("blocked-1", "fs__read_file", { path: "/same" }, "offer-1"),
        blockedCall("blocked-2", "fs__read_file", { path: "/same" }, "offer-2"),
      ],
      getToolShortName,
    );

    expect(getRemedyCircleAccessibleLabel(result.blockedAttempts[0])).toBe(
      "execute remedy plan for read file (/same, first call)",
    );
    expect(getRemedyCircleAccessibleLabel(result.blockedAttempts[1])).toBe(
      "execute remedy plan for read file (/same, second call)",
    );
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
        allowedCall("retry-after-approval", "fs__read_file", {
          path: "/a.txt",
        }),
      ],
      getToolShortName,
    );
    const target = result.byBlockedToolCallId.get("blocked-1");

    expect(target?.remedyToolCallIds).toEqual([
      "remedy-before-approval",
      "remedy-after-approval",
    ]);
    expect(target?.releasedToolCallId).toBe("retry-after-approval");
    expect(result.byRemedyToolCallId.get("remedy-before-approval")).toBe(
      target,
    );
    expect(result.byRemedyToolCallId.get("remedy-after-approval")).toBe(target);
  });

  it("unwraps both execute_remedy_plan and released retries dispatched through run_tool", () => {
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
          part: toolPart("run-remedy", "archestra__run_tool", {
            tool_name: "execute_remedy_plan",
            tool_args: JSON.stringify({
              offer_id: "offer-1",
              plan: "Continue",
            }),
          }),
        },
        {
          toolName: "archestra__run_tool",
          part: toolPart("run-retry", "archestra__run_tool", {
            tool_name: "fs__read_file",
            tool_args: JSON.stringify({ path: "/a.txt" }),
          }),
        },
      ],
      getToolShortName,
    );

    expect(result.byRemedyToolCallId.get("run-remedy")?.blockedToolCallId).toBe(
      "blocked-1",
    );
    expect(
      result.byReleasedToolCallId.get("run-retry")?.blockedToolCallId,
    ).toBe("blocked-1");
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
  options?: { output?: string },
): RemedyToolCall {
  return {
    toolName: "archestra__execute_remedy_plan",
    part: toolPart(
      toolCallId,
      "archestra__execute_remedy_plan",
      { offer_id: offerId, plan: "Continue" },
      options?.output ?? "[appa] Authorized.",
    ),
  };
}

function allowedCall(
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown> = {},
): RemedyToolCall {
  return {
    toolName,
    part: toolPart(toolCallId, toolName, input, "ok"),
  };
}

function toolPart(
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
  output: unknown = "ok",
): RemedyToolCall["part"] {
  return {
    type: `tool-${toolName}`,
    state: "output-available",
    toolCallId,
    input,
    output,
  } as unknown as RemedyToolCall["part"];
}

function getToolShortName(name: string): ArchestraToolShortName | null {
  const short = name.startsWith("archestra__") ? name.slice(11) : name;
  if (
    short === "get_remedy_plans" ||
    short === "execute_remedy_plan" ||
    short === "run_tool" ||
    short === "read_peer_message" ||
    short === "ask_user"
  ) {
    return short;
  }
  return null;
}
