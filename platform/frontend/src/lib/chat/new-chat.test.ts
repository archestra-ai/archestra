// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { isEmptyNewChat, openNewChat } from "@/lib/chat/new-chat";

describe("openNewChat", () => {
  it("reuses the empty chat the reader is on instead of opening another", () => {
    const navigate = vi.fn();
    expect(openNewChat({ pathname: "/chat", navigate })).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("opens the empty composer from a conversation or any other page", () => {
    for (const pathname of ["/chat/abc-123", "/agents", "/settings/llm"]) {
      const navigate = vi.fn();
      expect(openNewChat({ pathname, navigate })).toBe(true);
      expect(navigate).toHaveBeenCalledWith("/chat");
    }
  });
});

describe("isEmptyNewChat", () => {
  it("is true only on the composer itself", () => {
    expect(isEmptyNewChat("/chat")).toBe(true);
    expect(isEmptyNewChat("/chat/abc")).toBe(false);
    expect(isEmptyNewChat("/chat/runs/abc")).toBe(false);
    expect(isEmptyNewChat("/projects/abc")).toBe(false);
  });
});
