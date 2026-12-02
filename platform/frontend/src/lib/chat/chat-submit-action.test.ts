// @vitest-environment node
import { describe, expect, it } from "vitest";
import { classifyChatSubmitAction } from "@/lib/chat/chat-submit-action";

describe("classifyChatSubmitAction", () => {
  it("sends when idle with an empty pipeline", () => {
    expect(
      classifyChatSubmitAction({
        status: "ready",
        queueEnabled: true,
        directSendPending: false,
        isCompacting: false,
      }),
    ).toBe("send");
  });

  it("queues a send made before the conversation's session exists", () => {
    expect(
      classifyChatSubmitAction({
        status: "ready",
        queueEnabled: true,
        directSendPending: false,
        isCompacting: false,
        sessionPending: true,
      }),
    ).toBe("queue");
  });

  it("queues a submit made while a turn is streaming", () => {
    for (const status of ["submitted", "streaming"]) {
      expect(
        classifyChatSubmitAction({
          status,
          queueEnabled: true,
          directSendPending: false,
          isCompacting: false,
        }),
      ).toBe("queue");
    }
  });

  it("stops instead of queueing when queueing is off and a turn is streaming", () => {
    for (const status of ["submitted", "streaming"]) {
      expect(
        classifyChatSubmitAction({
          status,
          queueEnabled: false,
          directSendPending: false,
          isCompacting: false,
        }),
      ).toBe("stop");
    }
  });

  // The regression: after a direct send fires, the page's `status` still reads
  // "ready" for a render or two. A follow-up submit in that window must queue,
  // not start a second racing direct send (which reaches the model but clobbers
  // the first send's optimistic message so it never renders).
  it("queues a follow-up while a direct send is still settling (status lag)", () => {
    expect(
      classifyChatSubmitAction({
        status: "ready",
        queueEnabled: true,
        directSendPending: true,
        isCompacting: false,
      }),
    ).toBe("queue");
  });

  // A manual `/compact` rewrites the thread over REST, so the SDK status stays
  // "ready" for its whole duration. Sending into that races the rewrite; the
  // submit has to queue and drain once compaction settles.
  it("queues a submit made while a compaction is in progress", () => {
    expect(
      classifyChatSubmitAction({
        status: "ready",
        queueEnabled: true,
        directSendPending: false,
        isCompacting: true,
      }),
    ).toBe("queue");
  });

  it("still queues (not stops) when compaction overlaps a streaming turn", () => {
    // Auto-compaction runs inside the turn, so both flags are set at once.
    expect(
      classifyChatSubmitAction({
        status: "streaming",
        queueEnabled: true,
        directSendPending: false,
        isCompacting: true,
      }),
    ).toBe("queue");
  });
});
