import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFeature } from "@/lib/config/config.query";
import { McpAppRuntime } from "./mcp-app-view";

vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: "light" }),
}));

vi.mock("@/lib/config/config.query");

const defaultProps = {
  endpoint: { kind: "app" as const, appId: "synthetic-app" },
  toolResourceUri: "ui://synthetic/app",
  displayMode: "inline" as const,
  containerDimensions: { maxHeight: 480 },
  preloadedResource: { html: "<main>Connection probe</main>" },
  onDisplayModeChange: vi.fn(),
  onResourceStateChange: vi.fn(),
  onSizeChange: vi.fn(),
};

describe("MCP App host context lifecycle", () => {
  beforeEach(() => {
    vi.mocked(useFeature).mockReturnValue(
      null as unknown as ReturnType<typeof useFeature>,
    );
    document.documentElement.classList.remove("dark");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("waits for guest initialization and sends the latest dimensions and theme", async () => {
    const notifications = vi.spyOn(
      AppBridge.prototype,
      "sendHostContextChange",
    );
    const { rerender } = render(<McpAppRuntime {...defaultProps} />);
    await act(async () => {
      document.documentElement.classList.add("dark");
    });
    rerender(
      <McpAppRuntime
        {...defaultProps}
        displayMode="fullscreen"
        containerDimensions={{ maxHeight: 720 }}
      />,
    );
    expect(notifications).not.toHaveBeenCalled();

    const iframe = document.querySelector("iframe");
    if (!iframe) throw new Error("Missing sandbox iframe");
    await sendGuestMessage(iframe, {
      method: "ui/notifications/sandbox-proxy-ready",
    });
    expect(notifications).not.toHaveBeenCalled();

    await sendGuestMessage(iframe, {
      method: "ui/notifications/initialized",
    });
    expect(notifications).toHaveBeenCalledWith({
      displayMode: "fullscreen",
      availableDisplayModes: ["inline", "fullscreen"],
      containerDimensions: {},
    });
    expect(notifications).toHaveBeenCalledWith(
      expect.objectContaining({ theme: "dark" }),
    );

    rerender(
      <McpAppRuntime
        {...defaultProps}
        containerDimensions={{ maxHeight: 720 }}
      />,
    );
    expect(notifications).toHaveBeenCalledWith(
      expect.objectContaining({ containerDimensions: { maxHeight: 720 } }),
    );
    await act(async () => {
      document.documentElement.classList.remove("dark");
    });
    expect(notifications).toHaveBeenLastCalledWith(
      expect.objectContaining({ theme: "light" }),
    );
  });

  it("waits again after a reload and handles a disconnected transport", async () => {
    const notifications = vi.spyOn(
      AppBridge.prototype,
      "sendHostContextChange",
    );
    const { rerender, unmount } = render(<McpAppRuntime {...defaultProps} />);
    const iframe = document.querySelector("iframe");
    if (!iframe) throw new Error("Missing sandbox iframe");
    await sendGuestMessage(iframe, {
      method: "ui/notifications/sandbox-proxy-ready",
    });
    await sendGuestMessage(iframe, {
      method: "ui/notifications/initialized",
    });
    const bridge = notifications.mock.instances[0];
    if (!(bridge instanceof AppBridge)) {
      throw new Error("Missing connected bridge");
    }
    await act(async () => {
      await bridge.close();
      document.documentElement.classList.add("dark");
    });
    expect(notifications).toHaveBeenLastCalledWith(
      expect.objectContaining({ theme: "dark" }),
    );
    notifications.mockClear();
    rerender(<McpAppRuntime {...defaultProps} reloadNonce={1} />);
    expect(notifications).not.toHaveBeenCalled();
    await act(async () => {
      document.documentElement.classList.remove("dark");
    });
    expect(notifications).not.toHaveBeenCalled();
    const incomingIframe = document.querySelector("iframe");
    if (!(incomingIframe instanceof HTMLIFrameElement)) {
      throw new Error("Missing replacement sandbox iframe");
    }
    expect(incomingIframe).not.toBe(iframe);
    await sendGuestMessage(incomingIframe, {
      method: "ui/notifications/sandbox-proxy-ready",
    });
    await sendGuestMessage(incomingIframe, {
      method: "ui/notifications/initialized",
    });
    expect(notifications).toHaveBeenCalledWith(
      expect.objectContaining({ containerDimensions: { maxHeight: 480 } }),
    );
    unmount();
  });
});

async function sendGuestMessage(
  iframe: HTMLIFrameElement,
  message: { method: string },
): Promise<void> {
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe.contentWindow,
        origin: iframe.getAttribute("sandbox")?.includes("allow-same-origin")
          ? new URL(iframe.src).origin
          : "null",
        data: { jsonrpc: "2.0", ...message },
      }),
    );
  });
}
