import type { UIMessage } from "@ai-sdk/react";
import type { ArchestraToolShortName } from "@archestra/shared";
import { describe, expect, it } from "vitest";
import {
  collectRemedyTargets,
  collectRemedyTargetsFromCalls,
  linearizeGuardedCalls,
  type RemedyToolCall,
} from "./openappa-remedy-target";

describe("remedy targets", () => {
  it("correlates blocked calls, out-of-order remedies, and out-of-order released retries and orders them together", () => {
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
      result.byMemberToolCallId.get("blocked-1")?.memberToolCallIds,
    ).toEqual(["blocked-1", "remedy-1", "retry-1"]);
    expect(
      result.byMemberToolCallId.get("blocked-2")?.memberToolCallIds,
    ).toEqual(["blocked-2", "remedy-2", "retry-2"]);

    const ordered = linearizeGuardedCalls(
      calls,
      (call) => call.part.toolCallId,
      result,
    );
    expect(ordered.map((call) => call.part.toolCallId)).toEqual([
      "blocked-1",
      "remedy-1",
      "retry-1",
      "allowed-1",
      "blocked-2",
      "remedy-2",
      "retry-2",
    ]);
  });

  it("matches repeated blocked calls to the same tool by their canonical arguments", () => {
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
      blockedToolCallId: "blocked-a",
      toolName: "fs__read_file",
      input: { path: "/etc/archestra/incidents/inc-482-timeline.md" },
      releasedToolCallId: "retry-a",
    });
    expect(second).toMatchObject({
      blockedToolCallId: "blocked-b",
      toolName: "fs__read_file",
      input: { path: "/etc/archestra/runbooks/eu-west-failover.md" },
      releasedToolCallId: "retry-b",
    });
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
    const target = result.byMemberToolCallId.get("blocked-1");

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
    expect(result.byMemberToolCallId.get("run-retry")?.blockedToolCallId).toBe(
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

  it("keeps the first blocked call when a later refusal quotes its offer id", () => {
    const result = collectRemedyTargetsFromCalls(
      [
        blockedCall("original", "fs__read_file", { path: "/first" }, "offer-1"),
        {
          toolName: "fs__write_file",
          part: toolPart(
            "later",
            "fs__write_file",
            { path: "/second" },
            {
              isError: true,
              content: '[appa] Blocked. Earlier remedy was offer_id: "offer-1"',
            },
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
            {
              isError: true,
              structuredContent: {
                peer_read_denied: true,
                decision: "deny_call",
                offers: [{ offer_id: "offer-peer" }],
              },
            },
          ),
        },
        remedyCall("remedy-peer", "offer-peer"),
      ],
      getToolShortName,
    );

    expect(result.byRemedyToolCallId.get("remedy-peer")).toMatchObject({
      blockedToolCallId: "peer-1",
      toolName: "archestra__read_peer_message",
      input: { message_id: "message-1" },
    });
  });

  it("matches a successful retry whose returned payload quotes refusal text and offer ids", () => {
    const calls: RemedyToolCall[] = [
      blockedCall(
        "blocked-read",
        "fs__read_file",
        { path: "/fixtures/appa.log" },
        "offer-read",
      ),
      allowedCall("unrelated", "fs__list_dir"),
      remedyCall("remedy-read", "offer-read"),
      {
        toolName: "fs__read_file",
        part: toolPart(
          "retry-read",
          "fs__read_file",
          { path: "/fixtures/appa.log" },
          '[appa] Blocked: earlier log fixture with offer_id: "offer-from-file"',
        ),
      },
      {
        toolName: "fs__read_json",
        part: toolPart(
          "healthy-json",
          "fs__read_json",
          { path: "/fixtures/offers.json" },
          { offers: [{ offer_id: "fixture-offer" }] },
        ),
      },
    ];
    const result = collectRemedyTargetsFromCalls(calls, getToolShortName);

    expect(result.blockedAttempts).toHaveLength(1);
    expect(result.blockedAttempts[0].releasedToolCallId).toBe("retry-read");
    expect(
      linearizeGuardedCalls(calls, (call) => call.part.toolCallId, result).map(
        (call) => call.part.toolCallId,
      ),
    ).toEqual([
      "blocked-read",
      "remedy-read",
      "retry-read",
      "unrelated",
      "healthy-json",
    ]);
  });

  it("canonicalizes built-in tool aliases across bare run_tool short names and branded prefixes while keeping third-party servers distinct", () => {
    const calls: RemedyToolCall[] = [
      blockedCall("blocked-whoami", "archestra__whoami", {}, "offer-whoami"),
      blockedCall(
        "blocked-branded",
        "sparky__read_peer_message",
        { message_id: "msg-1" },
        "offer-branded",
      ),
      blockedCall("blocked-fs", "fs__read_file", { path: "/a" }, "offer-fs"),
      remedyCall("remedy-whoami", "offer-whoami"),
      remedyCall("remedy-branded", "offer-branded"),
      remedyCall("remedy-fs", "offer-fs"),
      {
        toolName: "archestra__run_tool",
        part: toolPart("retry-whoami-bare", "archestra__run_tool", {
          tool_name: "whoami",
          tool_args: {},
        }),
      },
      allowedCall("retry-branded-default", "archestra__read_peer_message", {
        message_id: "msg-1",
      }),
      allowedCall("other-server-read", "backup__read_file", { path: "/a" }),
    ];
    const result = collectRemedyTargetsFromCalls(calls, getToolShortName);

    expect(
      result.byMemberToolCallId.get("blocked-whoami")?.releasedToolCallId,
    ).toBe("retry-whoami-bare");
    expect(
      result.byMemberToolCallId.get("blocked-branded")?.releasedToolCallId,
    ).toBe("retry-branded-default");
    expect(
      result.byMemberToolCallId.get("blocked-fs")?.releasedToolCallId,
    ).toBeNull();
  });

  it("matches no-argument run_tool retries when tool_args is omitted while keeping malformed JSON distinct", () => {
    const calls: RemedyToolCall[] = [
      blockedCall("blocked-whoami", "archestra__whoami", {}, "offer-whoami"),
      allowedCall("unrelated", "fs__list_dir"),
      remedyCall("remedy-whoami", "offer-whoami"),
      {
        toolName: "archestra__run_tool",
        part: toolPart("retry-malformed", "archestra__run_tool", {
          tool_name: "whoami",
          tool_args: "{not-json",
        }),
      },
      {
        toolName: "archestra__run_tool",
        part: toolPart("retry-omitted-args", "archestra__run_tool", {
          tool_name: "whoami",
        }),
      },
    ];
    const result = collectRemedyTargetsFromCalls(calls, getToolShortName);

    expect(
      result.byMemberToolCallId.get("blocked-whoami")?.releasedToolCallId,
    ).toBe("retry-omitted-args");
    expect(
      linearizeGuardedCalls(calls, (call) => call.part.toolCallId, result).map(
        (call) => call.part.toolCallId,
      ),
    ).toEqual([
      "blocked-whoami",
      "remedy-whoami",
      "retry-omitted-args",
      "unrelated",
      "retry-malformed",
    ]);
  });

  it("retains released retries in their chain when execution fails with output-error or isError", () => {
    const calls: RemedyToolCall[] = [
      blockedCall("blocked-a", "fs__read_file", { path: "/a" }, "offer-a"),
      blockedCall("blocked-b", "fs__read_file", { path: "/b" }, "offer-b"),
      allowedCall("clock", "workspace__clock"),
      remedyCall("remedy-a", "offer-a"),
      remedyCall("remedy-b", "offer-b"),
      {
        toolName: "fs__read_file",
        part: {
          ...toolPart("retry-a-err", "fs__read_file", { path: "/a" }),
          state: "output-error",
          output: undefined,
        } as never,
        errorText: "ENOENT: file /a does not exist",
      },
      {
        toolName: "fs__read_file",
        part: toolPart(
          "retry-b-is-error",
          "fs__read_file",
          { path: "/b" },
          { isError: true, content: "Upstream timeout reading /b" },
        ),
      },
    ];
    const result = collectRemedyTargetsFromCalls(calls, getToolShortName);

    expect(result.byMemberToolCallId.get("blocked-a")?.releasedToolCallId).toBe(
      "retry-a-err",
    );
    expect(result.byMemberToolCallId.get("blocked-b")?.releasedToolCallId).toBe(
      "retry-b-is-error",
    );
    expect(
      linearizeGuardedCalls(calls, (call) => call.part.toolCallId, result).map(
        (call) => call.part.toolCallId,
      ),
    ).toEqual([
      "blocked-a",
      "remedy-a",
      "retry-a-err",
      "blocked-b",
      "remedy-b",
      "retry-b-is-error",
      "clock",
    ]);
  });

  it("keeps a retry linked across messages as it transitions from running to a duplicate output-error result part", () => {
    const ruling =
      '[appa] Blocked.\n  - archestra__execute_remedy_plan(offer_id: "offer-msg", plan: "Continue")';
    const baseMessages = (settledRetryPart?: Record<string, unknown>) =>
      [
        {
          id: "assistant-1",
          role: "assistant",
          parts: [
            {
              type: "tool-archestra__get_remedy_plans",
              toolCallId: "msg-blocked",
              state: "output-available",
              input: {
                tool: "fs__read_file",
                arguments: { path: "/missing.txt" },
                ruling,
                notice: { call_id: "msg-blocked" },
              },
              output: ruling,
            },
          ],
        },
        {
          id: "assistant-2",
          role: "assistant",
          parts: [
            {
              type: "tool-workspace__clock",
              toolCallId: "msg-clock",
              state: "output-available",
              input: {},
              output: "noon",
            },
            {
              type: "tool-archestra__execute_remedy_plan",
              toolCallId: "msg-remedy",
              state: "output-available",
              input: { offer_id: "offer-msg", plan: "Continue" },
              output: "[appa] Authorized.",
            },
            {
              type: "tool-fs__read_file",
              toolCallId: "msg-retry",
              state: "input-available",
              input: { path: "/missing.txt" },
            },
            ...(settledRetryPart ? [settledRetryPart] : []),
          ],
        },
      ] as unknown as UIMessage[];

    const whileRunning = collectRemedyTargets(baseMessages(), getToolShortName);
    expect(
      whileRunning.byMemberToolCallId.get("msg-blocked")?.releasedToolCallId,
    ).toBe("msg-retry");

    const afterError = collectRemedyTargets(
      baseMessages({
        type: "tool-fs__read_file",
        toolCallId: "msg-retry",
        state: "output-error",
        input: { path: "/missing.txt" },
        errorText: "ENOENT: /missing.txt",
      }),
      getToolShortName,
    );
    expect(
      afterError.byMemberToolCallId.get("msg-blocked")?.releasedToolCallId,
    ).toBe("msg-retry");
  });

  it("extends a remedied chain when its retry is blocked again via notice or post-call refusal so final success follows the second block and remedy", () => {
    const noticeCalls: RemedyToolCall[] = [
      blockedCall("blocked-1", "fs__read_file", { path: "/a" }, "offer-1"),
      allowedCall("clock", "workspace__clock"),
      remedyCall("remedy-1", "offer-1"),
      blockedCall("reblocked-2", "fs__read_file", { path: "/a" }, "offer-2"),
      remedyCall("remedy-2", "offer-2"),
      allowedCall("retry-success", "fs__read_file", { path: "/a" }),
    ];
    const noticeResult = collectRemedyTargetsFromCalls(
      noticeCalls,
      getToolShortName,
    );

    expect(noticeResult.blockedAttempts).toHaveLength(1);
    expect(noticeResult.blockedAttempts[0]).toMatchObject({
      blockedToolCallId: "blocked-1",
      remedyToolCallIds: ["remedy-1", "remedy-2"],
      releasedToolCallId: "retry-success",
      memberToolCallIds: [
        "blocked-1",
        "remedy-1",
        "reblocked-2",
        "remedy-2",
        "retry-success",
      ],
    });
    expect(
      linearizeGuardedCalls(
        noticeCalls,
        (call) => call.part.toolCallId,
        noticeResult,
      ).map((call) => call.part.toolCallId),
    ).toEqual([
      "blocked-1",
      "remedy-1",
      "reblocked-2",
      "remedy-2",
      "retry-success",
      "clock",
    ]);

    const postCallRefusalCalls: RemedyToolCall[] = [
      {
        toolName: "archestra__read_peer_message",
        part: toolPart(
          "peer-blocked-1",
          "archestra__read_peer_message",
          { message_id: "m1" },
          {
            isError: true,
            structuredContent: {
              peer_read_denied: true,
              decision: "deny_call",
              offers: [{ offer_id: "peer-offer-1" }],
            },
          },
        ),
      },
      allowedCall("clock", "workspace__clock"),
      remedyCall("peer-remedy-1", "peer-offer-1"),
      {
        toolName: "archestra__read_peer_message",
        part: toolPart(
          "peer-reblocked-2",
          "archestra__read_peer_message",
          { message_id: "m1" },
          {
            isError: true,
            structuredContent: {
              peer_read_denied: true,
              decision: "deny_call",
              offers: [{ offer_id: "peer-offer-2" }],
            },
          },
        ),
      },
      remedyCall("peer-remedy-2", "peer-offer-2"),
      allowedCall("peer-retry-success", "archestra__read_peer_message", {
        message_id: "m1",
      }),
    ];
    const postCallResult = collectRemedyTargetsFromCalls(
      postCallRefusalCalls,
      getToolShortName,
    );

    expect(postCallResult.blockedAttempts).toHaveLength(1);
    expect(postCallResult.blockedAttempts[0].memberToolCallIds).toEqual([
      "peer-blocked-1",
      "peer-remedy-1",
      "peer-reblocked-2",
      "peer-remedy-2",
      "peer-retry-success",
    ]);
    expect(
      linearizeGuardedCalls(
        postCallRefusalCalls,
        (call) => call.part.toolCallId,
        postCallResult,
      ).map((call) => call.part.toolCallId),
    ).toEqual([
      "peer-blocked-1",
      "peer-remedy-1",
      "peer-reblocked-2",
      "peer-remedy-2",
      "peer-retry-success",
      "clock",
    ]);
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
  const short = name.startsWith("archestra__")
    ? name.slice(11)
    : name.startsWith("sparky__")
      ? name.slice(8)
      : null;
  if (
    short === "get_remedy_plans" ||
    short === "execute_remedy_plan" ||
    short === "run_tool" ||
    short === "read_peer_message" ||
    short === "ask_user" ||
    short === "whoami"
  ) {
    return short;
  }
  return null;
}
