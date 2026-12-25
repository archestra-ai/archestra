import { beforeEach, describe, expect, test, vi } from "vitest";
// oxlint-disable-next-line no-restricted-imports -- asserts the dual-licensed RUM dual-emit; inert without the feature
import { rumClient } from "@/lib/rum.ee";
import { clipErrorMessage, trackEvent } from "./analytics";

const { mockCapture } = vi.hoisted(() => ({
  mockCapture: vi.fn(),
}));

// The PostHog queue: it replays into PostHog once initialized, or drops the
// call when analytics is off (see posthog-client.test).
vi.mock("./posthog-client", () => ({
  posthogClient: { capture: mockCapture },
}));

// Stubbed so no RUM batching/network runs; trackEvent's contract here is only
// which events it hands to the RUM singleton.
const trackProductEventSpy = vi
  .spyOn(rumClient, "trackProductEvent")
  .mockImplementation(() => {});

const MESSAGE_SENT_PROPERTIES = {
  conversationId: "52092964-0000-4000-8000-000000000000",
  agentId: "7ea04b80-0000-4000-8000-000000000000",
  messageLength: 42,
  fileCount: 1,
  hasSkill: false,
};

describe("trackEvent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("does not mirror user_authenticated to the RUM sink", () => {
    // The RUM client detects sign-ins itself (rumClient.setUser); mirroring
    // this event would double-count on deployments running both sinks.
    trackEvent("user_authenticated", {});

    expect(trackProductEventSpy).not.toHaveBeenCalled();
    expect(mockCapture).toHaveBeenCalledWith("user_authenticated", {});
  });

  test("feeds both sinks", () => {
    trackEvent("message_sent", MESSAGE_SENT_PROPERTIES);

    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(mockCapture).toHaveBeenCalledWith(
      "message_sent",
      MESSAGE_SENT_PROPERTIES,
    );
    expect(trackProductEventSpy).toHaveBeenCalledTimes(1);
    expect(trackProductEventSpy).toHaveBeenCalledWith(
      "archestra.message_sent",
      MESSAGE_SENT_PROPERTIES,
    );
  });

  test("leaves events the backend captures to the backend, but still feeds RUM", () => {
    trackEvent("skill_created", { skillId: "skill-1" });
    trackEvent("mcp_server_installed", { serverName: "github" });
    trackEvent("mcp_server_uninstalled", {
      serverId: "server-1",
      serverName: "github",
    });

    expect(mockCapture).not.toHaveBeenCalled();
    expect(trackProductEventSpy.mock.calls.map(([name]) => name)).toEqual([
      "archestra.skill_created",
      "archestra.mcp_server_installed",
      "archestra.mcp_server_uninstalled",
    ]);
  });
});

describe("clipErrorMessage", () => {
  test("returns undefined for non-string or empty input", () => {
    expect(clipErrorMessage(undefined)).toBeUndefined();
    expect(clipErrorMessage(null)).toBeUndefined();
    expect(clipErrorMessage(42)).toBeUndefined();
    expect(clipErrorMessage(new Error("boom"))).toBeUndefined();
    expect(clipErrorMessage("")).toBeUndefined();
  });

  test("clips an over-long message to 200 characters", () => {
    expect(clipErrorMessage("x".repeat(300))).toBe("x".repeat(200));
  });

  test("passes a short message through unchanged", () => {
    expect(clipErrorMessage("connection refused")).toBe("connection refused");
  });
});
